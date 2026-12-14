// QR Model 2, byte mode, level L. Version 10 fits Sotto's link. The larger symbols cover
// an own Relay address, including a 300-character origin after percent-encoding.
const sizes = [
  { version: 10, centers: [6, 28, 50], data: 274, blocks: 4, parity: 18 },
  { version: 15, centers: [6, 26, 48, 70], data: 523, blocks: 6, parity: 22 },
  { version: 24, centers: [6, 28, 54, 80, 106], data: 1174, blocks: 10, parity: 30 },
]

function multiply(a: number, b: number): number {
  let product = 0
  for (; b; b >>= 1) {
    if (b & 1) product ^= a
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
  }
  return product
}

/** Reed–Solomon generator with consecutive roots 1, 2, 4, … in QR's byte field. */
function generator(degree: number): number[] {
  const polynomial = [1]
  let root = 1
  for (let i = 0; i < degree; i++) {
    polynomial.push(0)
    for (let j = i + 1; j > 0; j--) polynomial[j] = polynomial[j]! ^ multiply(root, polynomial[j - 1]!)
    root = multiply(root, 2)
  }
  return polynomial
}

function codewords(bytes: Uint8Array, { data, blocks, parity }: typeof sizes[number]): number[] {
  // 4 bits of mode, 16 of length, the bytes, then the four zero bits of the terminator.
  const words = [0x40 | bytes.length >> 12, (bytes.length >> 4) & 255]
  let carry = (bytes.length & 15) << 4
  for (const byte of bytes) {
    words.push(carry | byte >> 4)
    carry = (byte & 15) << 4
  }
  words.push(carry)
  for (let pad = 0; words.length < data; pad++) words.push(pad % 2 ? 0x11 : 0xec)

  // Shorter blocks come first. Divide each by the generator, then interleave data and remainders separately.
  const divisor = generator(parity)
  const parts: number[][] = [], checks: number[][] = []
  let offset = 0
  for (let i = 0; i < blocks; i++) {
    const length = Math.floor(data / blocks) + Number(i >= blocks - data % blocks)
    const part = words.slice(offset, offset + length)
    offset += length
    const work = part.concat(Array<number>(parity).fill(0))
    for (let j = 0; j < length; j++) {
      const factor = work[j]!
      for (let k = 1; k <= parity; k++) work[j + k] = work[j + k]! ^ multiply(factor, divisor[k]!)
    }
    parts.push(part)
    checks.push(work.slice(length))
  }
  const result: number[] = []
  for (const group of [parts, checks]) {
    for (let i = 0; i < group.at(-1)!.length; i++) {
      for (const block of group) if (i < block.length) result.push(block[i]!)
    }
  }
  return result
}

/** A row-major matrix of modules, without the four-module quiet zone the view adds. */
export function connectQr(link: string): number[][] {
  const bytes = new TextEncoder().encode(link)
  const size = sizes.find(entry => entry.data >= bytes.length + 3)
  if (!size) throw new RangeError('Connect link too long for a QR code')
  const { version, centers } = size
  const n = 17 + 4 * version
  const grid = Array.from({ length: n }, () => Array<number>(n).fill(-1))
  const set = (x: number, y: number, bit: number): void => { grid[y]![x] = bit }
  // Finder patterns with their separators, then alignment patterns and timing tracks.
  function target(cx: number, cy: number, radius: number): void {
    for (let y = Math.max(0, cy - radius); y <= Math.min(n - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(n - 1, cx + radius); x++) {
        const ring = Math.max(Math.abs(x - cx), Math.abs(y - cy))
        set(x, y, Number(radius === 4 ? ring !== 2 && ring !== 4 : ring !== 1))
      }
    }
  }
  target(3, 3, 4)
  target(n - 4, 3, 4)
  target(3, n - 4, 4)
  for (const y of centers) for (const x of centers) if (grid[y]![x] === -1) target(x, y, 2)
  for (let i = 8; i < n - 8; i++) {
    set(6, i, 1 - i % 2)
    set(i, 6, 1 - i % 2)
  }

  // Two copies each of the version (with BCH check bits) and format (level L, mask 0).
  let check = version
  for (let i = 0; i < 12; i++) check = (check << 1) ^ (check & 0x800 ? 0x1f25 : 0)
  for (let i = 0; i < 18; i++) {
    const bit = ((version << 12 | check) >> i) & 1
    const x = n - 11 + i % 3, y = Math.floor(i / 3)
    set(x, y, bit)
    set(y, x, bit)
  }
  for (let i = 0; i < 15; i++) {
    const bit = (0x77c4 >> i) & 1
    set(8, i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, bit)
    set(i < 8 ? n - 1 - i : i === 8 ? 7 : 14 - i, 8, bit)
  }
  set(8, n - 8, 1)

  // Zigzag in pairs of columns, skipping reserved cells and the vertical timing track.
  const words = codewords(bytes, size)
  let cursor = 0, up = true
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let row = 0; row < n; row++) {
      const y = up ? n - 1 - row : row
      for (const x of [right, right - 1]) {
        if (grid[y]![x] !== -1) continue
        const bit = ((words[cursor >> 3] ?? 0) >> (7 - cursor % 8)) & 1
        set(x, y, bit ^ Number((x + y) % 2 === 0))
        cursor++
      }
    }
    up = !up
  }
  return grid
}
