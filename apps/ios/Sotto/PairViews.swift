import AVFoundation
import SwiftUI
import VisionKit
import SottoCore

/// Full screen until one computer is paired; after that, the Add computer sheet over Computers.
struct PairFlow: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        VStack(spacing: 0) {
            switch model.addStep {
            case .choose:
                if model.adding { HStack { cancel; Spacer() }.padding(.horizontal) }
                chooser
            case .machineName:
                HStack { back; Spacer(); if model.adding { cancel } }.padding(.horizontal)
                if let found = model.found { CodeStep(found: found) } else { NameStep() }
            case .scan:
                ScanCode(back: back)
            case .confirm(let link):
                HStack { back; Spacer() }.padding(.horizontal)
                ConfirmLink(link: link)
            }
        }
        .pageGround()
        .interactiveDismissDisabled(model.working)
    }
    private var cancel: some View {
        Button("Cancel") { model.adding = false }.frame(minHeight: 44)
            .accessibilityLabel(String(localized: "Cancel adding a computer", comment: "VoiceOver label for Cancel on the Add computer sheet."))
    }
    private var back: some View {
        Button {
            model.showAddStep(.choose)
        } label: {
            Image(systemName: "chevron.left").frame(width: 44, height: 44)
        }.accessibilityLabel(String(localized: "Back", comment: "VoiceOver label for the arrow back to the two ways to add a computer."))
            .disabled(model.working)
    }
    private var chooser: some View {
        ScrollView {
            VStack(spacing: Space.s2) {
                Text("Add computer").font(.figtree(28, .title, .bold)).accessibilityAddTraits(.isHeader)
                Text(String(localized: "Pair this iPhone with Sotto on a computer.", comment: "Introduction to the two ways to add a computer."))
                    .foregroundStyle(Palette.muted).multilineTextAlignment(.center).paragraphDirection()
                PairFeedback()
                choice("qrcode.viewfinder", String(localized: "Scan code", comment: "Opens the camera to scan the QR code for a Connect link."),
                       String(localized: "Reaches the computer from anywhere, through Sotto Connect. Show a Connect link on it: Settings › Hosts & phones › Pair a phone.", comment: "Below Scan code. The last three names are controls in the desktop app."), scan: true)
                    .padding(.top, Space.s3)
                choice("keyboard", String(localized: "Type a machine name", comment: "Choose the existing Tailscale pairing steps instead of scanning a code."),
                       String(localized: "On your tailnet. Needs Tailscale on this iPhone and the computer.", comment: "Below Type a machine name. A tailnet is the user’s private Tailscale network."), scan: false)
            }.padding(.horizontal, Space.s4).padding(.top, Space.s7).readingWidth()
        }
    }
    private func choice(_ icon: String, _ title: String, _ detail: String, scan: Bool) -> some View {
        Button {
            model.showAddStep(scan ? .scan : .machineName)
        } label: {
            HStack(spacing: Space.s3) {
                Image(systemName: icon).font(.title2).foregroundStyle(Palette.accent)
                    .frame(width: 44, height: 44).background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.sm))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Space.s1) {
                    Text(title).font(.sotto(.body, .semibold))
                    Text(detail).font(.sotto(.small)).foregroundStyle(Palette.muted).paragraphDirection()
                }.multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }
            .padding(Space.s4).frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).strokeBorder(scan ? Palette.accent.opacity(0.6) : Palette.border))
        }.buttonStyle(.plain).disabled(!model.storageReady)
    }
}

private struct ScanCode<Back: View>: View {
    @EnvironmentObject var model: AppModel
    @State private var allowed = false
    let back: Back
    var body: some View {
        VStack(spacing: Space.s4) {
            HStack {
                back.tint(.white)
                Spacer()
                Text(String(localized: "Scan code", comment: "Opens the camera to scan the QR code for a Connect link.")).fontWeight(.semibold)
                Spacer()
                Color.clear.frame(width: 44, height: 44)
            }
            Text(String(localized: "Scan the Connect link", comment: "Heading over the camera while looking for the QR code."))
                .font(.figtree(24, .title2, .bold)).accessibilityAddTraits(.isHeader)
            Text(String(localized: "On the computer: Settings › Hosts & phones › Pair a phone. On a computer without a screen, run sotto-host connect.", comment: "Where to find the QR code on a computer with or without a screen. Keep the command sotto-host connect unchanged."))
                .font(.subheadline).paragraphDirection()
            RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(.white, lineWidth: 3)
                .background(RoundedRectangle(cornerRadius: Radius.lg).blendMode(.destinationOut))
                .aspectRatio(1, contentMode: .fit).frame(maxWidth: 250, maxHeight: 250)
                .frame(maxHeight: .infinity)
            Text(String(localized: "The link works once, for five minutes.", comment: "Below the camera. A Connect link allows a single attempt."))
                .font(.footnote).padding(.bottom, Space.s6)
        }
        .multilineTextAlignment(.center).padding(.horizontal, Space.s4).foregroundStyle(.white)
        .background(Color.black.opacity(0.56).ignoresSafeArea()).compositingGroup()
        .background {
            ZStack {
                Color.black
                if allowed {
                    QRScanner { text in
                        guard case .scan = model.addStep else { return }
                        if let text { model.readConnectLink(text) } else { unavailable() }
                    }
                    .allowsHitTesting(false)
                }
            }.ignoresSafeArea()
        }
        .task {
            guard DataScannerViewController.isSupported else { unavailable(); return }
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            guard !Task.isCancelled else { return }
            if granted && DataScannerViewController.isAvailable { allowed = true } else { unavailable() }
        }
    }
    private func unavailable() {
        model.showAddStep(.choose, feedback: String(localized: "Sotto can’t use the camera. Allow camera access in Settings or open the Connect link on this iPhone.", comment: "The camera is unavailable for scanning a Connect link."))
    }
}

/// Read just the first QR code. No image or link leaves the scanner except for local confirmation.
private struct QRScanner: UIViewControllerRepresentable {
    let finish: (String?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(finish) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                recognizesMultipleItems: false, isGuidanceEnabled: false, isHighlightingEnabled: false)
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() } catch { Task { @MainActor in finish(nil) } }
        return scanner
    }
    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.delegate = nil
        scanner.stopScanning()
    }
    @MainActor final class Coordinator: DataScannerViewControllerDelegate {
        let finish: (String?) -> Void
        init(_ finish: @escaping (String?) -> Void) { self.finish = finish }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            guard case .barcode(let code)? = items.first else { return }
            scanner.stopScanning()
            finish(code.payloadStringValue ?? "")
        }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            finish(nil)
        }
    }
}

private struct ConfirmLink: View {
    @EnvironmentObject var model: AppModel
    let link: ConnectLink
    var body: some View {
        VStack(spacing: Space.s4) {
            ScrollView {
                VStack(spacing: Space.s4) {
                    Image(systemName: "laptopcomputer").font(.largeTitle).foregroundStyle(Palette.accent)
                        .frame(width: 72, height: 72).background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                        .accessibilityHidden(true)
                    VStack(spacing: Space.s2) {
                        Text(String(localized: "Pair with this computer?", comment: "Confirmation before using a Connect link from a computer whose name is not yet known."))
                            .font(.figtree(26, .title, .bold)).accessibilityAddTraits(.isHeader)
                        Text(String(localized: "This iPhone will read its threads, reply, and answer questions and permissions.", comment: "What pairing with the computer allows this iPhone to do."))
                            .foregroundStyle(Palette.muted).paragraphDirection()
                    }
                    VStack(spacing: 0) {
                        fact(String(localized: "Reached", comment: "How this iPhone can reach the computer, followed by “from anywhere”."),
                             String(localized: "from anywhere", comment: "Value beside Reached on the pairing confirmation."))
                        Divider()
                        fact(String(localized: "Connect relay", comment: "Label for the server address in the Connect link."),
                             link.relayDisplayHost, mono: true)
                        Divider()
                        fact(String(localized: "Also on your tailnet", comment: "Additional way to reach the computer on the user’s Tailscale network."),
                             String(localized: "when it answers", comment: "Value beside Also on your tailnet. The computer must answer on that network."))
                    }.sottoCard(.plain, radius: Radius.md)
                    Text(String(localized: "The Connect relay passes along sealed data it cannot read.", comment: "Privacy explanation below the Connect relay address."))
                        .font(.sotto(.small)).foregroundStyle(Palette.muted).paragraphDirection()
                    PairFeedback()
                }.multilineTextAlignment(.center).padding(.top, Space.s3)
            }
            Button(model.working ? String(localized: "Pairing…") : String(localized: "Pair")) {
                Task { await model.pair(link: link) }
            }.buttonStyle(ActionStyle(wide: true)).disabled(model.working || !model.storageReady || model.pairFeedback != nil)
        }.padding(.horizontal, Space.s6).padding(.bottom, Space.s3).readingWidth()
    }
    private func fact(_ label: String, _ value: String, mono: Bool = false) -> some View {
        HStack(spacing: Space.s2) {
            Text(label).foregroundStyle(Palette.muted).multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            Text(verbatim: value).font(mono ? .system(.footnote, design: .monospaced) : .subheadline)
                .multilineTextAlignment(.trailing)
        }.font(.subheadline).padding(.vertical, Space.s3).padding(.horizontal, Space.s4)
            .accessibilityElement(children: .combine)
    }
}

private struct StepHeader: View {
    let step: Int, title: String, detail: String
    var body: some View {
        VStack(spacing: 8) {
            Text("Step \(step) of 2").font(.subheadline).foregroundStyle(Palette.muted)
            Text(title).font(.figtree(28, .title, .bold)).multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
            Text(detail).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
                .paragraphDirection()
        }
    }
}

private struct PairFeedback: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if let feedback = model.pairFeedback {
            Text(feedback).font(.subheadline).foregroundStyle(Palette.warning).multilineTextAlignment(.center)
                .accessibilityAddTraits(.updatesFrequently)
                .paragraphDirection()
        }
    }
}

private struct FieldLabel: View {
    let text: String
    var body: some View {
        Text(text).font(.subheadline).fontWeight(.semibold).foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, alignment: .leading).accessibilityHidden(true)
    }
}

struct NameStep: View {
    @EnvironmentObject var model: AppModel
    @State private var name = ""
    @FocusState var focused: Bool
    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 24) {
                    StepHeader(step: 1, title: String(localized: "Add computer"),
                               detail: String(localized: "Read its name in Sotto on that computer: Settings › Hosts & phones. For a computer without a screen, first turn on Let phones reach it in Sotto on your main computer: Settings › Hosts & phones, then Phones on its row. Then use its name on your tailnet."))
                    VStack(spacing: 6) {
                        FieldLabel(text: String(localized: "Computer name on your tailnet"))
                        TextField("forge", text: $name).keyboardType(.URL).textContentType(.URL)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .submitLabel(.next).onSubmit(find).focused($focused).fieldSurface()
                            .accessibilityLabel("Computer name on your tailnet")
                    }
                    PairFeedback()
                }.padding(.horizontal, 24).padding(.top, 32)
            }.scrollDismissesKeyboard(.interactively)
            Button(model.working ? String(localized: "Finding it…", comment: "Pairing step 1 is looking for the computer by its name.") : String(localized: "Next", comment: "Goes on to pairing step 2."), action: find).buttonStyle(ActionStyle(wide: true))
                .disabled(model.working || !model.storageReady || name.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityLabel(model.working ? String(localized: "Finding the computer") : String(localized: "Find this computer"))
                .padding(.horizontal, 24).padding(.bottom, 12)
        }
        .onAppear { focused = true }
    }
    private func find() {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        Task { await model.find(name) }
    }
}

struct CodeStep: View {
    @EnvironmentObject var model: AppModel
    let found: FoundHost
    @State private var code = ""
    @State private var paired = 0
    @State private var refused = 0
    @FocusState var focused: Bool
    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 24) {
                    StepHeader(step: 2, title: String(localized: "Enter the pairing code"), detail: detail)
                    ZStack {
                        // The field takes the typing; the boxes show it. VoiceOver reads the field.
                        TextField("", text: $code).keyboardType(.asciiCapable).textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.characters).autocorrectionDisabled()
                            .submitLabel(.go).onSubmit(pair).focused($focused)
                            .foregroundStyle(.clear).tint(.clear).accessibilityLabel("Pairing code")
                        CodeBoxes(code: code, focused: focused).allowsHitTesting(false)
                    }
                    .contentShape(Rectangle()).onTapGesture { focused = true }
                    FoundLine(found: found)
                    PairFeedback()
                }.padding(.horizontal, 24).padding(.top, 32)
            }.scrollDismissesKeyboard(.interactively)
            Button(model.working ? String(localized: "Pairing…", comment: "This iPhone is pairing with a computer.") : String(localized: "Pair", comment: "Pairs this iPhone with the computer using the code."), action: pair).buttonStyle(ActionStyle(wide: true))
                .disabled(model.working || code.count != PairingCode.length)
                .accessibilityLabel(model.working ? String(localized: "pair-button.pairing", defaultValue: "Pairing", comment: "This iPhone is pairing with a computer.") : String(localized: "Pair with \(found.name)", comment: "%@ is the computer’s name."))
                .padding(.horizontal, 24).padding(.bottom, 12)
        }
        .onAppear { focused = true }
        .onChange(of: code) { _, typed in
            let cleaned = PairingCode.cleaned(typed)
            if cleaned != typed { code = cleaned }
        }
        .sensoryFeedback(.success, trigger: paired)
        .sensoryFeedback(.error, trigger: refused)
    }
    private var detail: String {
        String(localized: "In Sotto on \(found.name): Settings › Hosts & phones › Pair a phone. For a computer without a screen, it is in Sotto on your main computer: Settings › Hosts & phones, then Phones on its row, then Pair a phone. A code works once, for five minutes.", comment: "%@ is the computer’s name.")
    }
    private func pair() {
        guard code.count == PairingCode.length else { return }
        Task { await model.pair(code: code); if model.found == nil { paired += 1; code = "" } else { refused += 1 } }
    }
}

/// Where step 1 found Sotto, with the way back to step 1.
private struct FoundLine: View {
    @EnvironmentObject var model: AppModel
    let found: FoundHost
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "checkmark.circle").foregroundStyle(Palette.accent).accessibilityHidden(true)
            Text("Found Sotto at \(found.endpoint.address)").lineLimit(1).truncationMode(.middle)
            Button("Change") { model.showAddStep(.machineName) }.frame(minHeight: 44).disabled(model.working)
                .accessibilityLabel("Change computer")
        }.font(.subheadline).foregroundStyle(Palette.muted)
    }
}

/// Eight boxes in two groups of four, the way the computer shows a code.
private struct CodeBoxes: View {
    let code: String, focused: Bool
    var body: some View {
        let characters = Array(code)
        HStack(spacing: 5) {
            ForEach(0..<PairingCode.length, id: \.self) { index in
                if index == 4 { Text(verbatim: "–").foregroundStyle(Palette.muted).frame(width: 10) }
                let current = focused && index == min(characters.count, PairingCode.length - 1)
                Text(index < characters.count ? String(characters[index]) : " ")
                    .font(.system(size: 24, weight: .semibold, design: .monospaced))
                    .frame(width: 34, height: 50)
                    .background(Palette.surface, in: RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(current ? Palette.accent : Palette.border, lineWidth: current ? 2 : 1))
            }
        }
        .accessibilityHidden(true)
    }
}
