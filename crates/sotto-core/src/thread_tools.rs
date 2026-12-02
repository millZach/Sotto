//! Sotto's loopback MCP tool servers for the threads a host runs, as Node's `ThreadToolServer`
//! (`src/main/agents/threadToolServer.ts`): one HTTP server per tool server on `127.0.0.1`, started when a thread is first
//! given it, one bearer token per Sotto thread, no browser origin and bounded bodies. The token says which thread is
//! calling and nothing more; admission is never permission to act, and each tool decides what its thread may do.
//!
//! A host hands its providers one [`ThreadTools`] list ([`crate::provider::ProviderAdapter::use_thread_tools`]); each
//! provider asks it at every launch which servers a thread gets, as Node's adapters ask `scopedThreadServers`. Nothing
//! here logs: no token, prompt, argument or body reaches a log, and a token never shows in `Debug`.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, OnceCell, Semaphore};
use tokio::time::Instant;

use crate::provider::BoxFuture;

/// The header a client whose own limit cannot be raised sends with every request: how long it waits for one tool call,
/// in seconds (Muse, ADR-0079). It can only shorten a wait, never lengthen one.
pub const TOOL_WAIT_HEADER: &str = "Sotto-Tool-Wait";
/// The largest request body a server reads unless it says otherwise.
pub const DEFAULT_MAX_REQUEST_BYTES: usize = 128 * 1024;
/// The MCP versions a server answers in kind; any other gets the default.
const PROTOCOL_VERSIONS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
/// Calls one server reads or runs at once; the next is told to come back (429).
const MAX_IN_FLIGHT: usize = 16;
/// Sockets one server holds open at once, as Node's `maxConnections`.
const MAX_CONNECTIONS: usize = 32;
/// Node's `headersTimeout` and `requestTimeout`.
const HEADERS_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Node's default largest request head.
const MAX_HEAD_BYTES: usize = 16 * 1024;
/// The `pattern` zod writes beside every `format: "uuid"`, which a listed schema leaves out.
const ZOD_UUID_PATTERN: &str = "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$";

/// One header a client sends with every request to a server.
#[derive(Clone, PartialEq, Eq)]
pub struct McpHeader {
    pub name: String,
    pub value: String,
}

/// How a native client reaches one of Sotto's tool servers for one thread: loopback HTTP and a bearer token. Its
/// `Debug` names each header but never shows its value, since the token is one.
#[derive(Clone, PartialEq, Eq)]
pub struct ThreadMcpServer {
    pub name: String,
    pub url: String,
    pub headers: Vec<McpHeader>,
}

impl fmt::Debug for ThreadMcpServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names: Vec<&str> = self.headers.iter().map(|header| header.name.as_str()).collect();
        f.debug_struct("ThreadMcpServer").field("name", &self.name).field("url", &self.url).field("headers", &names).finish()
    }
}

impl ThreadMcpServer {
    /// The server as Node's `ThreadMcpServer` is written, which ACP clients take as it is: `{ name, type: "http", url,
    /// headers: [{ name, value }] }`.
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "type": "http",
            "url": self.url,
            "headers": self.headers.iter().map(|header| json!({ "name": header.name, "value": header.value })).collect::<Vec<_>>(),
        })
    }

    /// The headers as one object, name to value, as Claude Code's, Codex's and Muse's configs take them.
    pub fn headers_object(&self) -> Map<String, Value> {
        self.headers.iter().map(|header| (header.name.clone(), Value::String(header.value.clone()))).collect()
    }
}

/// One tool as a server describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct ThreadToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub output_schema: Option<Value>,
    pub annotations: Option<Value>,
    /// MCP's own metadata, sent as it is.
    pub meta: Option<Value>,
}

impl ThreadToolDefinition {
    /// The tool as `tools/list` sends it, as Node's `listedTool`: no `$schema` line, and no UUID regex where
    /// `format: "uuid"` already says it.
    pub fn listed(&self) -> Value {
        let mut listed = Map::new();
        listed.insert("name".into(), Value::String(self.name.clone()));
        listed.insert("description".into(), Value::String(self.description.clone()));
        listed.insert("inputSchema".into(), compact_schema(&self.input_schema));
        if let Some(schema) = &self.output_schema {
            listed.insert("outputSchema".into(), compact_schema(schema));
        }
        if let Some(annotations) = &self.annotations {
            listed.insert("annotations".into(), annotations.clone());
        }
        if let Some(meta) = &self.meta {
            listed.insert("_meta".into(), meta.clone());
        }
        Value::Object(listed)
    }
}

fn compact_schema(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(compact_schema).collect()),
        Value::Object(fields) => {
            let uuid = fields.get("format").and_then(Value::as_str) == Some("uuid");
            Value::Object(
                fields
                    .iter()
                    .filter(|(key, entry)| *key != "$schema" && !(uuid && *key == "pattern" && entry.as_str() == Some(ZOD_UUID_PATTERN)))
                    .map(|(key, entry)| (key.clone(), compact_schema(entry)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// What one tool call answers.
#[derive(Debug, Clone, PartialEq)]
pub struct ThreadToolResult {
    pub content: Vec<Value>,
    pub is_error: bool,
    pub structured_content: Option<Value>,
}

impl ThreadToolResult {
    pub fn text(text: impl Into<String>) -> Self {
        Self { content: vec![json!({ "type": "text", "text": text.into() })], is_error: false, structured_content: None }
    }

    pub fn error(text: impl Into<String>) -> Self {
        Self { is_error: true, ..Self::text(text) }
    }

    /// The result as MCP sends it: `isError` only when it is one.
    pub fn to_json(&self) -> Value {
        let mut result = Map::new();
        result.insert("content".into(), Value::Array(self.content.clone()));
        if self.is_error {
            result.insert("isError".into(), Value::Bool(true));
        }
        if let Some(structured) = &self.structured_content {
            result.insert("structuredContent".into(), structured.clone());
        }
        Value::Object(result)
    }

    /// The text of its first text part, for a test or a caller that reads the answer.
    pub fn first_text(&self) -> Option<&str> {
        self.content.iter().find_map(|part| part.get("text").and_then(Value::as_str))
    }
}

/// What one call knows about its caller beyond the thread: how long the client will wait, when it says, and whether it
/// went away before the call was answered, as it does when a turn is stopped.
#[derive(Clone, Default)]
pub struct ThreadToolCallContext {
    pub wait_ms: Option<u64>,
    gone: Option<watch::Receiver<bool>>,
}

impl ThreadToolCallContext {
    /// Whether the client has gone.
    pub fn is_gone(&self) -> bool {
        self.gone.as_ref().is_some_and(|gone| *gone.borrow())
    }

    /// Waits until the client goes; never, for a call made with no client.
    pub async fn gone(&mut self) {
        let Some(gone) = self.gone.as_mut() else { return std::future::pending().await };
        if gone.wait_for(|gone| *gone).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// What a server says about itself: its MCP name, the name in its handshake, its instructions to the model, what a call
/// it cannot make or that failed answers, and the largest body it reads when its tools take more than the default.
#[derive(Debug, Clone)]
pub struct ThreadToolServerIdentity {
    pub name: String,
    pub server_name: String,
    pub instructions: String,
    pub unavailable: String,
    pub failed: String,
    pub max_request_bytes: Option<usize>,
}

/// Runs one call for a thread: `Err` when it failed, which answers the server's `failed` words.
pub type ThreadToolInvoke =
    Arc<dyn Fn(String, String, Value, ThreadToolCallContext) -> BoxFuture<'static, Result<ThreadToolResult, ()>> + Send + Sync>;
/// What `tools/list` shows one thread, when threads get different tools from the same server.
pub type ThreadToolListFor = Arc<dyn Fn(&str) -> Vec<ThreadToolDefinition> + Send + Sync>;

#[derive(Default)]
struct Tokens {
    by_token: HashMap<String, String>,
    by_thread: HashMap<String, String>,
}

struct ServerInner {
    identity: ThreadToolServerIdentity,
    definitions: Vec<ThreadToolDefinition>,
    invoke: ThreadToolInvoke,
    list_for: Option<ThreadToolListFor>,
    tokens: Mutex<Tokens>,
    closed: AtomicBool,
    started: OnceCell<Option<u16>>,
    running: AtomicUsize,
    shutdown: watch::Sender<bool>,
    /// How long a request's head may take to arrive: Node's `headersTimeout`, shortened by a test.
    headers_timeout: Duration,
}

impl ServerInner {
    fn thread_of(&self, token: &str) -> Option<String> {
        self.tokens.lock().ok()?.by_token.get(token).cloned()
    }

    fn unavailable(&self) -> ThreadToolResult {
        ThreadToolResult::error(self.identity.unavailable.clone())
    }

    async fn call(&self, thread_id: String, name: String, args: Value, context: ThreadToolCallContext) -> ThreadToolResult {
        if self.closed.load(Ordering::SeqCst) || !self.definitions.iter().any(|tool| tool.name == name) {
            return self.unavailable();
        }
        match (self.invoke)(thread_id, name, args, context).await {
            Ok(result) => result,
            Err(()) => ThreadToolResult::error(self.identity.failed.clone()),
        }
    }
}

/// A thread-bound loopback MCP transport (see the module's own words). Dropping it stops its listener, as closing does.
pub struct ThreadToolServer {
    inner: Arc<ServerInner>,
}

impl Drop for ThreadToolServer {
    fn drop(&mut self) {
        self.inner.shutdown.send_replace(true);
    }
}

impl ThreadToolServer {
    pub fn new(
        identity: ThreadToolServerIdentity,
        definitions: Vec<ThreadToolDefinition>,
        invoke: ThreadToolInvoke,
        list_for: Option<ThreadToolListFor>,
    ) -> Self {
        let (shutdown, _) = watch::channel(false);
        Self {
            inner: Arc::new(ServerInner {
                identity,
                definitions,
                invoke,
                list_for,
                tokens: Mutex::new(Tokens::default()),
                closed: AtomicBool::new(false),
                started: OnceCell::new(),
                running: AtomicUsize::new(0),
                shutdown,
                headers_timeout: HEADERS_TIMEOUT,
            }),
        }
    }

    /// The same server with a shorter wait for a request's head, so a test need not sit through Node's.
    #[cfg(test)]
    fn with_headers_timeout(mut self, timeout: Duration) -> Self {
        Arc::get_mut(&mut self.inner).expect("a server not yet shared").headers_timeout = timeout;
        self
    }

    pub fn identity(&self) -> &ThreadToolServerIdentity {
        &self.inner.identity
    }

    pub fn definitions(&self) -> &[ThreadToolDefinition] {
        &self.inner.definitions
    }

    /// One call made here rather than over HTTP, as Node's `call`: unavailable once closed or for a tool it does not have.
    pub async fn call(&self, thread_id: &str, name: &str, args: Value, context: ThreadToolCallContext) -> ThreadToolResult {
        self.inner.call(thread_id.to_string(), name.to_string(), args, context).await
    }

    /// The server for this thread, started the first time any thread asks, with the thread's own token, made once and
    /// kept until it is revoked. Refused with the server's `unavailable` words once closed or when it cannot start.
    pub async fn mcp_server(&self, thread_id: &str) -> Result<ThreadMcpServer, String> {
        let unavailable = || self.inner.identity.unavailable.clone();
        if self.inner.closed.load(Ordering::SeqCst) || thread_id.is_empty() {
            return Err(unavailable());
        }
        let inner = Arc::clone(&self.inner);
        let port = self.inner.started.get_or_init(|| start(inner)).await.ok_or_else(unavailable)?;
        let token = {
            let mut tokens = self.inner.tokens.lock().map_err(|_| unavailable())?;
            if self.inner.closed.load(Ordering::SeqCst) {
                return Err(unavailable());
            }
            match tokens.by_thread.get(thread_id) {
                Some(token) => token.clone(),
                None => {
                    let token = new_token();
                    tokens.by_thread.insert(thread_id.to_string(), token.clone());
                    tokens.by_token.insert(token.clone(), thread_id.to_string());
                    token
                }
            }
        };
        Ok(ThreadMcpServer {
            name: self.inner.identity.name.clone(),
            url: format!("http://127.0.0.1:{port}/mcp"),
            headers: vec![McpHeader { name: "Authorization".into(), value: format!("Bearer {token}") }],
        })
    }

    /// Takes a thread's token away: its client is refused from its next request, a call it already sent included.
    pub fn revoke(&self, thread_id: &str) {
        if let Ok(mut tokens) = self.inner.tokens.lock() {
            if let Some(token) = tokens.by_thread.remove(thread_id) {
                tokens.by_token.remove(&token);
            }
        }
    }

    /// Stops the server: every token goes, every connection closes, and nothing is started again.
    pub fn close(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        if let Ok(mut tokens) = self.inner.tokens.lock() {
            tokens.by_token.clear();
            tokens.by_thread.clear();
        }
        self.inner.shutdown.send_replace(true);
    }
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

async fn start(inner: Arc<ServerInner>) -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let shutdown = inner.shutdown.subscribe();
    if *shutdown.borrow() {
        return None;
    }
    tokio::spawn(accept(Arc::downgrade(&inner), listener, port, shutdown));
    Some(port)
}

async fn accept(inner: Weak<ServerInner>, listener: TcpListener, port: u16, mut shutdown: watch::Receiver<bool>) {
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    let Ok(permit) = Arc::clone(&connections).try_acquire_owned() else { continue };
                    let Some(inner) = inner.upgrade() else { break };
                    let connection_shutdown = shutdown.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        serve_connection(inner, stream, port, connection_shutdown).await;
                    });
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            },
        }
    }
}

struct RequestHead {
    method: String,
    target: String,
    http_11: bool,
    headers: Vec<(String, String)>,
}

impl RequestHead {
    /// The first value of a header, as Node keeps the first `Host`, `Authorization`, `Origin` or `Content-Type`.
    fn first(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    /// Every value of a header joined with `, `, as Node joins a header it knows nothing of.
    fn joined(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self.headers.iter().filter(|(key, _)| key == name).map(|(_, value)| value.as_str()).collect();
        (!values.is_empty()).then(|| values.join(", "))
    }

    fn keeps_alive(&self) -> bool {
        let connection = self.joined("connection").unwrap_or_default().to_ascii_lowercase();
        if self.http_11 {
            !connection.split(',').any(|token| token.trim() == "close")
        } else {
            connection.split(',').any(|token| token.trim() == "keep-alive")
        }
    }
}

enum HeadRead {
    Head(RequestHead),
    Closed,
    TooLarge,
    Malformed,
}

async fn read_head(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> HeadRead {
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let head: Vec<u8> = buffer.drain(..end + 4).collect();
            return parse_head(&head[..end]).map_or(HeadRead::Malformed, HeadRead::Head);
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return HeadRead::TooLarge;
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return HeadRead::Closed,
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
        }
    }
}

fn parse_head(head: &[u8]) -> Option<RequestHead> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next().filter(|method| !method.is_empty())?.to_string();
    let target = request_line.next().filter(|target| !target.is_empty())?.to_string();
    let version = request_line.next()?;
    if request_line.next().is_some() {
        return None;
    }
    let http_11 = match version {
        "HTTP/1.1" => true,
        "HTTP/1.0" => false,
        _ => return None,
    };
    let mut headers = Vec::new();
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.is_empty() || name.trim() != name {
            return None;
        }
        headers.push((name.to_ascii_lowercase(), value.trim().to_string()));
    }
    Some(RequestHead { method, target, http_11, headers })
}

enum BodyRead {
    Body(Vec<u8>),
    TooLarge,
    Malformed,
    Closed,
}

async fn read_body(stream: &mut TcpStream, buffer: &mut Vec<u8>, head: &RequestHead, max: usize) -> BodyRead {
    let chunked = match head.joined("transfer-encoding") {
        // Only a plain `chunked` is read; any other coding (`gzip, chunked`) is refused, as Node's parser does.
        Some(encoding) if encoding.trim().eq_ignore_ascii_case("chunked") => true,
        Some(_) => return BodyRead::Malformed,
        None => false,
    };
    if chunked {
        if head.first("content-length").is_some() {
            return BodyRead::Malformed;
        }
        return read_chunked(stream, buffer, max).await;
    }
    // One `Content-Length` at most: Node's parser refuses a second one, even one that says the same length.
    let mut lengths = head.headers.iter().filter(|(key, _)| key == "content-length").map(|(_, value)| value.trim());
    let length = match (lengths.next(), lengths.next()) {
        (None, _) => 0,
        (Some(raw), None) => match content_length(raw) {
            Some(length) => length,
            None => return BodyRead::Malformed,
        },
        (Some(_), Some(_)) => return BodyRead::Malformed,
    };
    if length > max {
        return BodyRead::TooLarge;
    }
    if fill(stream, buffer, length).await.is_err() {
        return BodyRead::Closed;
    }
    BodyRead::Body(buffer.drain(..length).collect())
}

/// A `Content-Length` as Node's parser reads one: decimal digits and nothing else, so `+2` is refused.
fn content_length(raw: &str) -> Option<usize> {
    (!raw.is_empty() && raw.bytes().all(|byte| byte.is_ascii_digit())).then(|| raw.parse().ok()).flatten()
}

/// A chunk's size line as Node's parser reads one: hex digits and nothing else, then the line's end or a `;` before an
/// extension, so `+a`, a space or a `0x` is refused.
fn chunk_size(line: &str) -> Option<usize> {
    let size = line.split_once(';').map_or(line, |(size, _)| size);
    (!size.is_empty() && size.bytes().all(|byte| byte.is_ascii_hexdigit())).then(|| usize::from_str_radix(size, 16).ok()).flatten()
}

/// Reads until `buffer` holds at least `wanted` bytes.
async fn fill(stream: &mut TcpStream, buffer: &mut Vec<u8>, wanted: usize) -> Result<(), ()> {
    let mut chunk = [0u8; 8192];
    while buffer.len() < wanted {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return Err(()),
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
        }
    }
    Ok(())
}

async fn read_line(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Result<String, ()> {
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = buffer.windows(2).position(|window| window == b"\r\n") {
            let line: Vec<u8> = buffer.drain(..end + 2).collect();
            return String::from_utf8(line[..end].to_vec()).map_err(|_| ());
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(());
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return Err(()),
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
        }
    }
}

async fn read_chunked(stream: &mut TcpStream, buffer: &mut Vec<u8>, max: usize) -> BodyRead {
    let mut body = Vec::new();
    loop {
        let Ok(line) = read_line(stream, buffer).await else { return BodyRead::Closed };
        let Some(size) = chunk_size(&line) else { return BodyRead::Malformed };
        if size == 0 {
            // Trailers, if any, end with an empty line.
            loop {
                match read_line(stream, buffer).await {
                    Ok(trailer) if trailer.is_empty() => return BodyRead::Body(body),
                    Ok(_) => continue,
                    Err(()) => return BodyRead::Closed,
                }
            }
        }
        if body.len().checked_add(size).is_none_or(|total| total > max) {
            return BodyRead::TooLarge;
        }
        if fill(stream, buffer, size + 2).await.is_err() {
            return BodyRead::Closed;
        }
        body.extend(buffer.drain(..size));
        if buffer.drain(..2).as_slice() != b"\r\n" {
            return BodyRead::Malformed;
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    }
}

/// Writes one answer. Every answer says `Cache-Control: no-store`; one that ends the connection says so.
async fn respond(stream: &mut TcpStream, status: u16, body: Option<&Value>, extra: &[(&str, &str)], close: bool) -> std::io::Result<()> {
    let encoded = body.map(Value::to_string).unwrap_or_default();
    let mut head = format!("HTTP/1.1 {status} {}\r\nCache-Control: no-store\r\nContent-Length: {}\r\n", reason(status), encoded.len());
    if body.is_some() {
        head.push_str("Content-Type: application/json\r\n");
    }
    for (name, value) in extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if close {
        head.push_str("Connection: close\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(encoded.as_bytes()).await?;
    stream.flush().await
}

/// Counts one request among those a server reads or runs at once, until it is answered.
struct Running<'a>(&'a AtomicUsize);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A JSON-RPC frame as Node's schema takes it: `jsonrpc` "2.0", an optional `id` that is a string of at most 256
/// characters or a safe integer, a `method` of at most 128 characters, and any `params`.
struct Frame {
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn parse_frame(value: &Value) -> Option<Frame> {
    let fields = value.as_object()?;
    if fields.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    let id = match fields.get("id") {
        None => None,
        Some(Value::String(id)) if utf16_len(id) <= 256 => Some(Value::String(id.clone())),
        Some(Value::Number(number)) => {
            let integer = if let Some(integer) = number.as_i64() {
                integer
            } else {
                let float = number.as_f64()?;
                if float.fract() != 0.0 || float.abs() > MAX_SAFE_INTEGER {
                    return None;
                }
                float as i64
            };
            if (integer as f64).abs() > MAX_SAFE_INTEGER {
                return None;
            }
            Some(Value::from(integer))
        }
        Some(_) => return None,
    };
    let method = fields.get("method").and_then(Value::as_str).filter(|method| utf16_len(method) <= 128)?.to_string();
    Some(Frame { id, method, params: fields.get("params").cloned() })
}

/// The wait a client declared on this request, read strictly: a whole number of seconds from 1 to an hour, else none.
fn declared_wait(head: &RequestHead) -> Option<u64> {
    let declared = head.joined(&TOOL_WAIT_HEADER.to_ascii_lowercase())?;
    let digits = declared.as_bytes();
    let shaped = (1..=4).contains(&digits.len()) && digits[0] != b'0' && digits.iter().all(u8::is_ascii_digit);
    let seconds: u64 = declared.parse().ok().filter(|_| shaped)?;
    (seconds <= 3_600).then_some(seconds * 1_000)
}

enum Served {
    KeepAlive,
    Close,
}

async fn serve_connection(inner: Arc<ServerInner>, mut stream: TcpStream, port: u16, mut shutdown: watch::Receiver<bool>) {
    let mut buffer = Vec::new();
    let mut answered = false;
    loop {
        let read = tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => return,
            read = tokio::time::timeout(inner.headers_timeout, read_head(&mut stream, &mut buffer)) => read,
        };
        let head = match read {
            Err(_) => {
                // Node answers 408 only on a connection it has answered nothing on yet, whether its head began or it
                // sent nothing at all (checked against Node 24). One kept alive after an answer it closes without a
                // word, so a pooled client that reuses the socket just then never reads a 408 as its answer.
                if !answered {
                    let _ = respond(&mut stream, 408, None, &[], true).await;
                }
                return;
            }
            Ok(HeadRead::Closed) => return,
            Ok(HeadRead::TooLarge) => {
                let _ = respond(&mut stream, 431, None, &[], true).await;
                return;
            }
            Ok(HeadRead::Malformed) => {
                let _ = respond(&mut stream, 400, None, &[], true).await;
                return;
            }
            Ok(HeadRead::Head(head)) => head,
        };
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        let served = tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => return,
            served = serve_request(&inner, &mut stream, &mut buffer, &head, port, deadline) => served,
        };
        match served {
            Ok(Served::KeepAlive) if head.keeps_alive() => answered = true,
            _ => return,
        }
    }
}

/// One request, checked in Node's order: the listener's own address and path, the thread's token, the method, the
/// body's type, how many are running, its size, then the frame.
async fn serve_request(
    inner: &ServerInner,
    stream: &mut TcpStream,
    buffer: &mut Vec<u8>,
    head: &RequestHead,
    port: u16,
    deadline: Instant,
) -> std::io::Result<Served> {
    let expected_host = format!("127.0.0.1:{port}");
    if inner.closed.load(Ordering::SeqCst) || head.first("origin").is_some() || head.first("host") != Some(expected_host.as_str()) || head.target != "/mcp" {
        respond(stream, 403, None, &[], true).await?;
        return Ok(Served::Close);
    }
    let token = head.first("authorization").and_then(|authorization| authorization.strip_prefix("Bearer ")).unwrap_or("").to_string();
    let Some(thread_id) = inner.thread_of(&token) else {
        respond(stream, 401, None, &[], true).await?;
        return Ok(Served::Close);
    };
    if head.method != "POST" {
        respond(stream, 405, None, &[("Allow", "POST")], true).await?;
        return Ok(Served::Close);
    }
    if !head.first("content-type").is_some_and(|kind| kind.starts_with("application/json")) {
        respond(stream, 415, None, &[], true).await?;
        return Ok(Served::Close);
    }
    if inner.running.fetch_add(1, Ordering::SeqCst) >= MAX_IN_FLIGHT {
        inner.running.fetch_sub(1, Ordering::SeqCst);
        respond(stream, 429, None, &[], true).await?;
        return Ok(Served::Close);
    }
    let _running = Running(&inner.running);
    if head.first("expect").is_some_and(|expect| expect.eq_ignore_ascii_case("100-continue")) {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
    }
    let max = inner.identity.max_request_bytes.unwrap_or(DEFAULT_MAX_REQUEST_BYTES);
    let body = match tokio::time::timeout_at(deadline, read_body(stream, buffer, head, max)).await {
        Err(_) => {
            respond(stream, 408, None, &[], true).await?;
            return Ok(Served::Close);
        }
        Ok(BodyRead::Closed) => return Ok(Served::Close),
        Ok(BodyRead::TooLarge) => {
            respond(stream, 413, None, &[], true).await?;
            return Ok(Served::Close);
        }
        Ok(BodyRead::Malformed) => {
            respond(stream, 400, None, &[], true).await?;
            return Ok(Served::Close);
        }
        Ok(BodyRead::Body(body)) => body,
    };
    // Node reads the body as UTF-8, a broken sequence becoming U+FFFD, before it parses it.
    let Ok(parsed) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&body)) else {
        respond(stream, 400, None, &[], false).await?;
        return Ok(Served::KeepAlive);
    };
    let Some(frame) = parse_frame(&parsed) else {
        respond(stream, 400, None, &[], false).await?;
        return Ok(Served::KeepAlive);
    };
    let Some(id) = frame.id else {
        respond(stream, 202, None, &[], false).await?;
        return Ok(Served::KeepAlive);
    };
    let result = match frame.method.as_str() {
        "initialize" => {
            let asked = frame.params.as_ref().and_then(|params| params.get("protocolVersion")).and_then(Value::as_str);
            let version = asked.filter(|asked| PROTOCOL_VERSIONS.contains(asked)).unwrap_or(DEFAULT_PROTOCOL_VERSION);
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": inner.identity.server_name, "version": "1.0.0" },
                "instructions": inner.identity.instructions,
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            let tools = match &inner.list_for {
                Some(list_for) => list_for(&thread_id),
                None => inner.definitions.clone(),
            };
            json!({ "tools": tools.iter().map(ThreadToolDefinition::listed).collect::<Vec<_>>() })
        }
        "tools/call" => {
            let call = frame.params.as_ref().and_then(Value::as_object).and_then(|params| {
                let name = params.get("name")?.as_str().filter(|name| utf16_len(name) <= 128)?.to_string();
                let arguments = match params.get("arguments") {
                    None | Some(Value::Null) => json!({}),
                    Some(arguments) => arguments.clone(),
                };
                Some((name, arguments))
            });
            let Some((name, arguments)) = call else {
                respond(stream, 400, None, &[], false).await?;
                return Ok(Served::KeepAlive);
            };
            // Admission is checked again once the body is read: a revoked client cannot dispatch a queued call.
            if inner.thread_of(&token).as_deref() != Some(thread_id.as_str()) {
                respond(stream, 401, None, &[], true).await?;
                return Ok(Served::Close);
            }
            let (gone_tx, gone_rx) = watch::channel(false);
            let context = ThreadToolCallContext { wait_ms: declared_wait(head), gone: Some(gone_rx) };
            let call = inner.call(thread_id.clone(), name, arguments, context);
            tokio::pin!(call);
            // The connection closing before the answer is written is the client giving up on this call.
            let mut chunk = [0u8; 4096];
            let mut client_gone = false;
            let answer = loop {
                tokio::select! {
                    biased;
                    answer = &mut call => break answer,
                    read = stream.read(&mut chunk), if !client_gone => match read {
                        Ok(0) | Err(_) => {
                            client_gone = true;
                            gone_tx.send_replace(true);
                        }
                        // What a client sends while its call waits is kept for the next request, up to one
                        // request's worth: a client that sends more is refused, since a call may wait an hour.
                        Ok(n) if buffer.len() + n <= MAX_HEAD_BYTES + max => buffer.extend_from_slice(&chunk[..n]),
                        Ok(_) => {
                            client_gone = true;
                            gone_tx.send_replace(true);
                        }
                    },
                }
            };
            if client_gone {
                return Ok(Served::Close);
            }
            answer.to_json()
        }
        _ => {
            let reply = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "This method is unavailable." } });
            respond(stream, 200, Some(&reply), &[], false).await?;
            return Ok(Served::KeepAlive);
        }
    };
    let reply = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    respond(stream, 200, Some(&reply), &[], false).await?;
    Ok(Served::KeepAlive)
}

/// A tool server only some threads get, as Node's `ScopedThreadTools`: `mcp_server` answers `None` for every other
/// thread, so an adapter asks for it at each launch and offers nothing when there is nothing to offer.
pub trait ScopedThreadTools: Send + Sync {
    fn name(&self) -> &str;
    fn definitions(&self) -> Vec<ThreadToolDefinition>;
    /// How long one call may take before the client gives up, when that is longer than the client's own default.
    fn timeout_ms(&self) -> Option<u64> {
        None
    }
    fn mcp_server<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<Option<ThreadMcpServer>, String>>;
}

/// One of a thread's servers, beside the names of the tools it serves and how long a call to it may take.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedServer {
    pub server: ThreadMcpServer,
    pub tool_names: Vec<String>,
    pub timeout_ms: Option<u64>,
}

/// The host's list of scoped tool servers, handed to every provider once. The host fills it once its servers exist;
/// until then, and on a host with none, every thread gets none.
#[derive(Clone, Default)]
pub struct ThreadTools {
    servers: Arc<RwLock<Vec<Arc<dyn ScopedThreadTools>>>>,
}

impl fmt::Debug for ThreadTools {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names: Vec<String> = self.servers.read().map(|servers| servers.iter().map(|server| server.name().to_string()).collect()).unwrap_or_default();
        f.debug_struct("ThreadTools").field("servers", &names).finish()
    }
}

impl ThreadTools {
    pub fn new(servers: Vec<Arc<dyn ScopedThreadTools>>) -> Self {
        Self { servers: Arc::new(RwLock::new(servers)) }
    }

    /// Puts the host's servers on the list every provider holds.
    pub fn set(&self, servers: Vec<Arc<dyn ScopedThreadTools>>) {
        if let Ok(mut held) = self.servers.write() {
            *held = servers;
        }
    }

    /// Each server on the list by its name, with the names of the tools it serves, whichever threads it answers for, as
    /// Node's adapters walk `threadTools` to know Sotto's own tools when a client asks about one.
    pub fn tool_names(&self) -> Vec<(String, Vec<String>)> {
        let servers: Vec<Arc<dyn ScopedThreadTools>> = self.servers.read().map(|servers| servers.clone()).unwrap_or_default();
        servers.iter().map(|server| (server.name().to_string(), server.definitions().into_iter().map(|tool| tool.name).collect())).collect()
    }

    /// The servers this thread is given, in list order, as Node's `scopedThreadServers`: one that cannot answer fails the
    /// whole list, so the launch that asked fails rather than starting without it.
    pub async fn scoped_servers(&self, thread_id: &str) -> Result<Vec<ScopedServer>, String> {
        let servers: Vec<Arc<dyn ScopedThreadTools>> = self.servers.read().map(|servers| servers.clone()).unwrap_or_default();
        let mut scoped = Vec::new();
        for entry in servers {
            if let Some(server) = entry.mcp_server(thread_id).await? {
                scoped.push(ScopedServer {
                    server,
                    tool_names: entry.definitions().into_iter().map(|tool| tool.name).collect(),
                    timeout_ms: entry.timeout_ms(),
                });
            }
        }
        Ok(scoped)
    }
}

/// A stand-in server the providers' tests hand their adapters.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    /// `sotto_watcher` serving `tell_watcher` and `ready_to_merge`, answering for the one thread it names.
    pub(crate) struct OneThread(pub &'static str);

    impl ScopedThreadTools for OneThread {
        fn name(&self) -> &str {
            "sotto_watcher"
        }
        fn definitions(&self) -> Vec<ThreadToolDefinition> {
            ["tell_watcher", "ready_to_merge"]
                .into_iter()
                .map(|name| ThreadToolDefinition {
                    name: name.into(),
                    description: String::new(),
                    input_schema: json!({ "type": "object" }),
                    output_schema: None,
                    annotations: None,
                    meta: None,
                })
                .collect()
        }
        fn mcp_server<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<Option<ThreadMcpServer>, String>> {
            Box::pin(async move {
                Ok((thread_id == self.0).then(|| ThreadMcpServer {
                    name: "sotto_watcher".into(),
                    url: "http://127.0.0.1:4100/mcp".into(),
                    headers: vec![McpHeader { name: "Authorization".into(), value: "Bearer t".into() }],
                }))
            })
        }
    }

    pub(crate) fn one_thread(thread_id: &'static str) -> ThreadTools {
        ThreadTools::new(vec![Arc::new(OneThread(thread_id))])
    }

    /// A server that cannot answer for any thread, so every launch that asks it fails.
    pub(crate) struct Failing;

    impl ScopedThreadTools for Failing {
        fn name(&self) -> &str {
            "sotto_failing"
        }
        fn definitions(&self) -> Vec<ThreadToolDefinition> {
            Vec::new()
        }
        fn mcp_server<'a>(&'a self, _thread_id: &'a str) -> BoxFuture<'a, Result<Option<ThreadMcpServer>, String>> {
            Box::pin(async { Err("The tool server could not start.".to_string()) })
        }
    }

    pub(crate) fn failing() -> ThreadTools {
        ThreadTools::new(vec![Arc::new(Failing)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    fn identity() -> ThreadToolServerIdentity {
        ThreadToolServerIdentity {
            name: "sotto_test".into(),
            server_name: "sotto-test".into(),
            instructions: "Test instructions.".into(),
            unavailable: "Unavailable.".into(),
            failed: "Failed.".into(),
            max_request_bytes: Some(1_024),
        }
    }

    fn definition(name: &str) -> ThreadToolDefinition {
        ThreadToolDefinition {
            name: name.into(),
            description: "A test tool.".into(),
            input_schema: json!({ "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
                "properties": { "id": { "type": "string", "format": "uuid", "pattern": ZOD_UUID_PATTERN } } }),
            output_schema: None,
            annotations: None,
            meta: None,
        }
    }

    /// A server whose `echo` tool answers the thread and arguments, whose `wait` tool waits for its client to go and
    /// counts that, and whose `fail` tool fails.
    fn server(gone: Arc<AtomicU32>) -> ThreadToolServer {
        ThreadToolServer::new(
            identity(),
            vec![definition("echo"), definition("wait"), definition("fail")],
            Arc::new(move |thread_id, name, args, mut context| {
                let gone = Arc::clone(&gone);
                Box::pin(async move {
                    match name.as_str() {
                        "echo" => Ok(ThreadToolResult::text(format!("{thread_id} {args} {:?}", context.wait_ms))),
                        "wait" => {
                            context.gone().await;
                            gone.fetch_add(1, Ordering::SeqCst);
                            Ok(ThreadToolResult::text("late"))
                        }
                        _ => Err(()),
                    }
                })
            }),
            None,
        )
    }

    fn port_of(server: &ThreadMcpServer) -> u16 {
        server.url.trim_start_matches("http://127.0.0.1:").trim_end_matches("/mcp").parse().unwrap()
    }

    fn bearer(server: &ThreadMcpServer) -> String {
        server.headers[0].value.clone()
    }

    /// Sends one raw request and reads the answer to its end: its status, its headers and its body.
    async fn send(port: u16, request: String) -> (u16, String, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        read_answer(&mut stream).await
    }

    async fn read_answer(stream: &mut TcpStream) -> (u16, String, String) {
        let mut raw = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            if let Some(end) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8(raw[..end].to_vec()).unwrap();
                let length: usize = head
                    .lines()
                    .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").map(|value| value.parse().unwrap()))
                    .unwrap_or(0);
                while raw.len() < end + 4 + length {
                    let n = stream.read(&mut chunk).await.unwrap();
                    assert!(n > 0, "the answer ended early");
                    raw.extend_from_slice(&chunk[..n]);
                }
                let status = head.split(' ').nth(1).unwrap().parse().unwrap();
                let body = String::from_utf8(raw[end + 4..end + 4 + length].to_vec()).unwrap();
                return (status, head, body);
            }
            let n = stream.read(&mut chunk).await.unwrap();
            assert!(n > 0, "the connection closed before an answer");
            raw.extend_from_slice(&chunk[..n]);
        }
    }

    fn post(port: u16, authorization: &str, body: &str, extra: &str) -> String {
        format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {authorization}\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    async fn rpc(port: u16, authorization: &str, frame: Value) -> (u16, Value) {
        let (status, _, body) = send(port, post(port, authorization, &frame.to_string(), "")).await;
        (status, if body.is_empty() { Value::Null } else { serde_json::from_str(&body).unwrap() })
    }

    #[tokio::test]
    async fn a_thread_gets_its_own_token_on_loopback_and_keeps_it() {
        let server = server(Arc::default());
        let first = server.mcp_server("thread-a").await.unwrap();
        assert_eq!(first.name, "sotto_test");
        assert!(first.url.starts_with("http://127.0.0.1:") && first.url.ends_with("/mcp"));
        assert_eq!(first.headers[0].name, "Authorization");
        let token = bearer(&first).strip_prefix("Bearer ").unwrap().to_string();
        assert_eq!(URL_SAFE_NO_PAD.decode(&token).unwrap().len(), 32);
        assert_eq!(server.mcp_server("thread-a").await.unwrap(), first, "a thread's token is made once");
        let other = server.mcp_server("thread-b").await.unwrap();
        assert_eq!(other.url, first.url, "one listener serves every thread");
        assert_ne!(bearer(&other), bearer(&first));
        assert!(server.mcp_server("").await.is_err());
        let debug = format!("{first:?}");
        assert!(!debug.contains(&token), "a token never shows in Debug: {debug}");
        assert_eq!(first.to_json()["type"], "http");
        assert_eq!(first.to_json()["headers"][0]["value"], bearer(&first));
    }

    #[tokio::test]
    async fn every_answer_refuses_another_host_an_origin_a_path_and_a_stranger() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let port = port_of(&given);
        let auth = bearer(&given);
        let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();

        let (status, head, _) = send(port, post(port, &auth, &ping, "")).await;
        assert_eq!(status, 200);
        assert!(head.contains("Cache-Control: no-store"), "{head}");

        let wrong_host = post(port, &auth, &ping, "").replace(&format!("Host: 127.0.0.1:{port}"), &format!("Host: localhost:{port}"));
        let (status, head, _) = send(port, wrong_host).await;
        assert_eq!(status, 403);
        assert!(head.contains("Cache-Control: no-store"), "{head}");
        assert_eq!(send(port, post(port, &auth, &ping, "Origin: http://127.0.0.1\r\n")).await.0, 403);
        assert_eq!(send(port, post(port, &auth, &ping, "").replacen("/mcp", "/mcp?x=1", 1)).await.0, 403);
        assert_eq!(send(port, post(port, "Bearer nobody", &ping, "")).await.0, 401);
        assert_eq!(send(port, post(port, &auth.replace("Bearer ", "Basic "), &ping, "")).await.0, 401);
    }

    #[tokio::test]
    async fn method_type_size_and_frame_are_checked_in_nodes_order() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let port = port_of(&given);
        let auth = bearer(&given);

        let get = format!("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth}\r\n\r\n");
        let (status, head, _) = send(port, get).await;
        assert_eq!(status, 405);
        assert!(head.contains("Allow: POST"), "{head}");
        let text = post(port, &auth, "{}", "").replace("Content-Type: application/json", "Content-Type: text/plain");
        assert_eq!(send(port, text).await.0, 415);
        let charset = post(port, &auth, &json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string(), "")
            .replace("Content-Type: application/json", "Content-Type: application/json; charset=utf-8");
        assert_eq!(send(port, charset).await.0, 200);
        assert_eq!(send(port, post(port, &auth, &"x".repeat(1_025), "")).await.0, 413, "past this server's own limit");
        assert_eq!(send(port, post(port, &auth, "{not json", "")).await.0, 400);
        for frame in [
            json!({ "jsonrpc": "1.0", "id": 1, "method": "ping" }),
            json!({ "jsonrpc": "2.0", "id": null, "method": "ping" }),
            json!({ "jsonrpc": "2.0", "id": 1.5, "method": "ping" }),
            json!({ "jsonrpc": "2.0", "id": "x".repeat(257), "method": "ping" }),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "m".repeat(129) }),
            json!([{ "jsonrpc": "2.0", "id": 1, "method": "ping" }]),
        ] {
            assert_eq!(rpc(port, &auth, frame.clone()).await.0, 400, "{frame}");
        }
        let (status, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
        assert_eq!((status, body), (202, Value::Null), "a notification is taken and answered with nothing");
        let (status, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": "x", "method": "resources/list" })).await;
        assert_eq!(status, 200);
        assert_eq!(body, json!({ "jsonrpc": "2.0", "id": "x", "error": { "code": -32601, "message": "This method is unavailable." } }));
        for params in [json!({ "name": 3 }), json!({}), json!({ "name": "n".repeat(129) })] {
            let (status, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": params })).await;
            assert_eq!((status, body), (400, Value::Null), "a call without a usable name is refused: {params}");
        }
    }

    #[tokio::test]
    async fn initialize_echoes_a_known_version_and_lists_compacted_tools() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        for (asked, answered) in [("2025-03-26", "2025-03-26"), ("2025-11-25", "2025-11-25"), ("1999-01-01", "2025-06-18")] {
            let (_, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": asked } })).await;
            assert_eq!(body["result"]["protocolVersion"], answered);
        }
        let (_, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })).await;
        assert_eq!(
            body["result"],
            json!({ "protocolVersion": "2025-06-18", "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "sotto-test", "version": "1.0.0" }, "instructions": "Test instructions." })
        );
        let (_, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" })).await;
        assert_eq!(body, json!({ "jsonrpc": "2.0", "id": 2, "result": {} }));
        let (_, body) = rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" })).await;
        let tools = body["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(tools[0]["inputSchema"], json!({ "type": "object", "properties": { "id": { "type": "string", "format": "uuid" } } }));
    }

    #[tokio::test]
    async fn a_call_carries_its_thread_and_wait_and_a_failure_or_stranger_tool_answers_in_words() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        let call = |name: &str| json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": { "x": 1 } } }).to_string();
        let (_, _, body) = send(port, post(port, &auth, &call("echo"), "Sotto-Tool-Wait: 300\r\n")).await;
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["result"], json!({ "content": [{ "type": "text", "text": "thread-a {\"x\":1} Some(300000)" }] }));
        for wait in ["0", "3601", "05", "abc", "10000"] {
            let (_, _, body) = send(port, post(port, &auth, &call("echo"), &format!("Sotto-Tool-Wait: {wait}\r\n"))).await;
            assert!(body.contains("None"), "{wait}: {body}");
        }
        let (_, body) = rpc(port, &auth, serde_json::from_str(&call("fail")).unwrap()).await;
        assert_eq!(body["result"], json!({ "content": [{ "type": "text", "text": "Failed." }], "isError": true }));
        let (_, body) = rpc(port, &auth, serde_json::from_str(&call("nothing")).unwrap()).await;
        assert_eq!(body["result"], json!({ "content": [{ "type": "text", "text": "Unavailable." }], "isError": true }));
    }

    #[tokio::test]
    async fn a_revoked_or_closed_thread_is_refused_and_a_closed_server_starts_nothing() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let other = server.mcp_server("thread-b").await.unwrap();
        let port = port_of(&given);
        let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
        server.revoke("thread-a");
        assert_eq!(rpc(port, &bearer(&given), ping.clone()).await.0, 401);
        assert_eq!(rpc(port, &bearer(&other), ping.clone()).await.0, 200, "only that thread's token goes");
        let again = server.mcp_server("thread-a").await.unwrap();
        assert_ne!(bearer(&again), bearer(&given), "a thread asked again after a revoke gets a new token");
        server.close();
        assert!(server.mcp_server("thread-b").await.is_err());
        let refused = server.call("thread-b", "echo", json!({}), ThreadToolCallContext::default()).await;
        assert_eq!(refused.first_text(), Some("Unavailable."));
    }

    #[tokio::test]
    async fn sixteen_running_calls_turn_the_next_away_and_a_client_that_goes_is_heard() {
        let gone = Arc::new(AtomicU32::new(0));
        let server = server(Arc::clone(&gone));
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        let wait = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "wait" } }).to_string();
        let mut waiting = Vec::new();
        for _ in 0..16 {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(post(port, &auth, &wait, "").as_bytes()).await.unwrap();
            waiting.push(stream);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while server.inner.running.load(Ordering::SeqCst) < 16 {
            assert!(Instant::now() < deadline, "the calls never all started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).await.0, 429);
        drop(waiting);
        while gone.load(Ordering::SeqCst) < 16 {
            assert!(Instant::now() < deadline, "a client's going was not heard: {}", gone.load(Ordering::SeqCst));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        while server.inner.running.load(Ordering::SeqCst) > 0 {
            assert!(Instant::now() < deadline, "the gone calls were never counted out");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).await.0, 200);
    }

    #[tokio::test]
    async fn one_connection_carries_several_requests_and_a_chunked_body() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        for id in 1..=2 {
            let frame = json!({ "jsonrpc": "2.0", "id": id, "method": "ping" }).to_string();
            stream.write_all(post(port, &auth, &frame, "").as_bytes()).await.unwrap();
            let (status, _, body) = read_answer(&mut stream).await;
            assert_eq!(status, 200);
            assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["id"], id);
        }
        let frame = json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" }).to_string();
        let (head, tail) = frame.split_at(10);
        let chunked = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{head}\r\n{:x}\r\n{tail}\r\n0\r\n\r\n",
            head.len(),
            tail.len()
        );
        stream.write_all(chunked.as_bytes()).await.unwrap();
        let (status, _, body) = read_answer(&mut stream).await;
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["id"], 3);
    }

    #[tokio::test]
    async fn framing_node_refuses_is_refused_and_an_overflowing_chunk_size_is_too_large() {
        let server = server(Arc::default());
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        let start = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth}\r\nContent-Type: application/json\r\n");
        let frame = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();
        let chunked = |size: String| format!("{start}Transfer-Encoding: chunked\r\n\r\n{size}\r\n{frame}\r\n0\r\n\r\n");
        let length = frame.len();
        let cases = [
            (format!("{start}Content-Length: {}\r\nContent-Length: 2\r\n\r\n{frame}", frame.len()), 400),
            (format!("{start}Content-Length: {0}\r\nContent-Length: {0}\r\n\r\n{frame}", frame.len()), 400),
            (format!("{start}Transfer-Encoding: gzip, chunked\r\n\r\n{:x}\r\n{frame}\r\n0\r\n\r\n", frame.len()), 400),
            (format!("{start}Transfer-Encoding: chunked\r\n\r\n1\r\n{{\r\n{:x}\r\n", usize::MAX), 413),
            // Node's parser takes digits only for a length, and hex digits, then `;` and an extension, for a chunk's size.
            (format!("{start}Content-Length: +{length}\r\n\r\n{frame}"), 400),
            (chunked(format!("+{length:x}")), 400),
            (chunked(format!(" {length:x}")), 400),
            (chunked(format!("{length:x} ")), 400),
            (chunked(format!("{length:x} ;name=value")), 400),
            (chunked(format!("0x{length:x}")), 400),
            (chunked(format!("{length:x};name=value")), 200),
        ];
        for (request, expected) in cases {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            assert_eq!(read_answer(&mut stream).await.0, expected, "{request:?}");
        }
        assert_eq!(rpc(port, &auth, json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" })).await.0, 200);
    }

    /// Node's server closes a connection that sent nothing, or was kept alive after an answer, without a word once it has
    /// waited; only a first request whose head began and never finished is answered 408.
    #[tokio::test]
    async fn an_idle_connection_closes_without_a_word_and_only_an_unfinished_first_head_is_answered_408() {
        // Long enough that a busy machine still writes each request's first bytes inside it; the four wait together.
        let server = server(Arc::default()).with_headers_timeout(Duration::from_secs(2));
        let given = server.mcp_server("thread-a").await.unwrap();
        let (port, auth) = (port_of(&given), bearer(&given));
        let ping = post(port, &auth, &json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string(), "");
        let unfinished = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n");
        // Sends each part in turn, reading the answer after every whole request, then reads everything the server writes
        // until it closes the connection.
        let rest = async |parts: &[&str]| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            for part in parts {
                stream.write_all(part.as_bytes()).await.unwrap();
                if *part == ping.as_str() {
                    assert_eq!(read_answer(&mut stream).await.0, 200);
                }
            }
            let mut rest = Vec::new();
            tokio::time::timeout(Duration::from_secs(60), stream.read_to_end(&mut rest)).await.expect("the server kept the connection").unwrap();
            String::from_utf8(rest).unwrap()
        };

        let (ping, unfinished) = (ping.as_str(), unfinished.as_str());
        let (kept, nothing, twice, once) = ([ping], [], [ping, unfinished], [unfinished]);
        let (kept, silent, again, started) = tokio::join!(rest(&kept), rest(&nothing), rest(&twice), rest(&once));
        assert_eq!(kept, "", "a kept-alive connection left idle");
        assert_eq!(again, "", "a second head that never finished");
        assert!(silent.starts_with("HTTP/1.1 408 Request Timeout\r\n"), "a connection that sent nothing: {silent:?}");
        assert!(started.starts_with("HTTP/1.1 408 Request Timeout\r\n"), "{started:?}");
    }

    struct Scoped {
        name: &'static str,
        gives: bool,
        server: ThreadToolServer,
    }

    impl ScopedThreadTools for Scoped {
        fn name(&self) -> &str {
            self.name
        }
        fn definitions(&self) -> Vec<ThreadToolDefinition> {
            self.server.definitions().to_vec()
        }
        fn mcp_server<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<Option<ThreadMcpServer>, String>> {
            Box::pin(async move { if self.gives { self.server.mcp_server(thread_id).await.map(Some) } else { Ok(None) } })
        }
    }

    #[tokio::test]
    async fn the_list_gives_a_thread_each_server_that_answers_for_it_in_order() {
        let tools = ThreadTools::default();
        assert!(tools.scoped_servers("thread-a").await.unwrap().is_empty(), "an empty list gives nothing");
        let named = |name: &'static str, gives| {
            Arc::new(Scoped { name, gives, server: ThreadToolServer::new(ThreadToolServerIdentity { name: name.into(), ..identity() }, vec![definition("echo")], Arc::new(|_, _, _, _| Box::pin(async { Err(()) })), None) })
                as Arc<dyn ScopedThreadTools>
        };
        tools.set(vec![named("first", true), named("skipped", false), named("second", true)]);
        let scoped = tools.scoped_servers("thread-a").await.unwrap();
        let names: Vec<&str> = scoped.iter().map(|entry| entry.server.name.as_str()).collect();
        assert_eq!(names, ["first", "second"]);
        assert_eq!(scoped[0].tool_names, ["echo"]);
        let closed = Scoped { name: "closed", gives: true, server: server(Arc::default()) };
        closed.server.close();
        tools.set(vec![named("first", true), Arc::new(closed)]);
        assert_eq!(tools.scoped_servers("thread-a").await.unwrap_err(), "Unavailable.", "one that cannot answer fails the launch");
    }
}
