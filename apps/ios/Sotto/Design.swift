import SwiftUI
import SottoCore
import UIKit

// The iPhone's Glow look (ADR-0051): one type scale and one spacing scale in Figtree, colour from the chosen
// theme, a wash at the top of each page, glass over content, and glows that say what needs the user and
// what is working. `docs/prototypes/iphone-redesign/glow-refined.html`, on the
// `prototype/iphone-glow-redesign` branch, is the reference for every value here.

// MARK: - Theme

private struct ThemeIDKey: EnvironmentKey {
    /// Read from this iPhone's preferences when nothing above has set it, so a sheet still paints the theme.
    static var defaultValue: String { PhonePreferences().themeID }
}

private struct DensityKey: EnvironmentKey {
    static var defaultValue: PhoneDensity { PhonePreferences().density }
}

private struct ResolvedPaletteKey: EnvironmentKey {
    static let defaultValue: ResolvedThemePalette? = nil
}

private struct GlowKey: EnvironmentKey {
    static var defaultValue: PhoneGlow { PhonePreferences().glow }
}
private struct ProseScaleKey: EnvironmentKey {
    static let defaultValue: CGFloat = 1
}

private struct ScreenKey: EnvironmentKey {
    static let defaultValue = CGSize(width: 430, height: 932)
}

extension EnvironmentValues {
    /// The chosen palette's id. Set once at the root from the stored preference.
    var sottoThemeID: String {
        get { self[ThemeIDKey.self] }
        set { self[ThemeIDKey.self] = newValue }
    }
    /// Comfortable or compact, for the spacing that density changes.
    var sottoDensity: PhoneDensity {
        get { self[DensityKey.self] }
        set { self[DensityKey.self] = newValue }
    }
    /// Pre-resolved colours for the chosen palette, injected once at the root so `ThemeRole.resolve` avoids
    /// scanning palettes or constructing `Color`s on every view evaluation.
    var sottoResolvedPalette: ResolvedThemePalette? {
        get { self[ResolvedPaletteKey.self] }
        set { self[ResolvedPaletteKey.self] = newValue }
    }
    /// How much larger a conversation's words are drawn than the type scale's: a step larger in a thread held
    /// sideways on the Duo (Zach's pick, November 9, 2026, round 5), 1 everywhere else.
    var proseScale: CGFloat {
        get { self[ProseScaleKey.self] }
        set { self[ProseScaleKey.self] = newValue }
    }
    /// How strongly the lights shine. Set once at the root from the stored preference.
    var sottoGlow: PhoneGlow {
        get { self[GlowKey.self] }
        set { self[GlowKey.self] = newValue }
    }
    /// The whole screen's size, safe areas included, set at the root. Glass's backdrop is laid across it.
    var sottoScreen: CGSize {
        get { self[ScreenKey.self] }
        set { self[ScreenKey.self] = newValue }
    }
    /// Glass's tints while Glass paints see-through (ADR-0150). Nil for every other theme, and for Glass under Reduce
    /// Transparency, which paints Glass's solid roles as any theme paints its own.
    var sottoGlass: GlassTints? {
        guard sottoThemeID == ThemePalettes.glass.id, !accessibilityReduceTransparency else { return nil }
        return ThemePalettes.glassTints(dark: colorScheme == .dark)
    }
    /// The chosen palette in the appearance in effect here. Read it with `@Environment(\.sottoTheme)` where a
    /// view needs a `Color` (gradients, shadows); everywhere else, `Palette` roles resolve it themselves.
    var sottoTheme: ThemeSwatch {
        let pair = sottoResolvedPalette ?? ThemePalettes.resolvedPalette(sottoThemeID)
        return pair.swatch(dark: colorScheme == .dark)
    }
}

/// Pre-built `Color`s for one half of a palette so `ThemeRole.resolve` does a direct property read.
final class ResolvedThemeSwatch: @unchecked Sendable {
    let swatch: ThemeSwatch
    let canvas: Color, surface: Color, raised: Color, overlay: Color, border: Color
    let ink: Color, muted: Color, placeholder: Color
    let accent: Color, onAccent: Color, accentSurface: Color, accentText: Color
    let warning: Color, warningSurface: Color, warningText: Color
    let danger: Color, dangerSurface: Color, dangerText: Color
    let bubble: Color, bubbleInk: Color, code: Color, codeInk: Color
    let hairline: Color, fillSoft: Color, fillSofter: Color

    init(_ swatch: ThemeSwatch) {
        self.swatch = swatch
        canvas = swatch.canvas.color
        surface = swatch.surface.color
        raised = swatch.surfaceRaised.color
        overlay = swatch.surfaceOverlay.color
        border = swatch.border.color
        ink = swatch.text.color
        muted = swatch.mutedText.color
        placeholder = swatch.placeholder.color
        accent = swatch.accent.color
        onAccent = swatch.accentForeground.color
        accentSurface = swatch.accentSurface.color
        accentText = swatch.accentText.color
        warning = swatch.warning.color
        warningSurface = swatch.warningSurface.color
        warningText = swatch.warningText.color
        danger = swatch.error.color
        dangerSurface = swatch.errorSurface.color
        dangerText = swatch.dangerText.color
        bubble = swatch.messageSurface.color
        bubbleInk = swatch.messageForeground.color
        code = swatch.codeBackground.color
        codeInk = swatch.codeForeground.color
        hairline = ink.opacity(0.1)
        fillSoft = ink.opacity(0.07)
        fillSofter = ink.opacity(0.045)
    }

    func color(_ role: ThemeRoleName) -> Color {
        switch role {
        case .canvas: return canvas
        case .surface: return surface
        case .raised: return raised
        case .overlay: return overlay
        case .border: return border
        case .ink: return ink
        case .muted: return muted
        case .placeholder: return placeholder
        case .accent: return accent
        case .onAccent: return onAccent
        case .accentSurface: return accentSurface
        case .accentText: return accentText
        case .warning: return warning
        case .warningSurface: return warningSurface
        case .warningText: return warningText
        case .danger: return danger
        case .dangerSurface: return dangerSurface
        case .dangerText: return dangerText
        case .bubble: return bubble
        case .bubbleInk: return bubbleInk
        case .code: return code
        case .codeInk: return codeInk
        case .hairline: return hairline
        case .fillSoft: return fillSoft
        case .fillSofter: return fillSofter
        }
    }
}

/// Both halves of a built-in palette with pre-resolved `Color`s.
final class ResolvedThemePalette: @unchecked Sendable {
    let palette: ThemePalette
    let light: ResolvedThemeSwatch
    let dark: ResolvedThemeSwatch
    init(_ palette: ThemePalette) {
        self.palette = palette
        self.light = ResolvedThemeSwatch(palette.light)
        self.dark = ResolvedThemeSwatch(palette.dark)
    }
    func resolved(dark: Bool) -> ResolvedThemeSwatch { dark ? self.dark : self.light }
    func swatch(dark: Bool) -> ThemeSwatch { dark ? palette.dark : palette.light }
}

extension ThemePalettes {
    static let defaultID = "sotto"
    private static let defaultResolved = ResolvedThemePalette(sotto)
    private static let byID: [String: ResolvedThemePalette] = {
        var table: [String: ResolvedThemePalette] = [:]
        for palette in all {
            table[palette.id] = palette.id == defaultID ? defaultResolved : ResolvedThemePalette(palette)
        }
        for (old, replacement) in retired {
            if let mapped = table[replacement] { table[old] = mapped }
        }
        return table
    }()
    static func resolvedPalette(_ id: String) -> ResolvedThemePalette {
        byID[id] ?? byID[PhoneThemeID.current(id)] ?? defaultResolved
    }
    /// A built-in palette by id; a retired one reads as its replacement, and an id this build does not know as Sotto.
    static func named(_ id: String) -> ThemePalette {
        resolvedPalette(id).palette
    }
}

extension ThemePalettes {
    static func glassTints(dark: Bool) -> GlassTints { dark ? glassTintsDark : glassTintsLight }
}

extension ThemeTint {
    /// The tint as SwiftUI lays it over what is under it.
    var fill: Color { color.color.opacity(alpha) }
}

extension ThemePalette {
    func swatch(dark: Bool) -> ThemeSwatch { dark ? self.dark : self.light }
    /// A colour that follows light and dark by itself, for places outside the environment such as the root tint.
    func adaptive(_ role: ThemeRoleName) -> Color {
        let lightColor = self.light.rgb(role)
        let darkColor = self.dark.rgb(role)
        return Color(uiColor: UIColor { traits in
            let chosen = traits.userInterfaceStyle == .dark ? darkColor : lightColor
            return UIColor(red: chosen.red, green: chosen.green, blue: chosen.blue, alpha: 1)
        })
    }
}

extension ThemeRGB {
    var color: Color { Color(.sRGB, red: red, green: green, blue: blue, opacity: 1) }
    /// The same colour for Core Animation, at `alpha`.
    func uiColor(_ alpha: CGFloat) -> UIColor {
        UIColor(red: CGFloat(red), green: CGFloat(green), blue: CGFloat(blue), alpha: alpha)
    }
    /// This colour with `amount` of another laid over it, as a translucent tint composites.
    func mixed(with other: ThemeRGB, _ amount: Double) -> ThemeRGB {
        ThemeRGB(red + (other.red - red) * amount, green + (other.green - green) * amount, blue + (other.blue - blue) * amount)
    }
}

/// How strongly surfaces are tinted. `tests/unit/shared/iosPalettes.test.ts` checks text contrast against these
/// same amounts; change them together.
enum Tint {
    static let needsYou = 0.11
    static let working = 0.09
    static let answered = 0.14
    static let chosen = 0.2
    static let accentPill = 0.13
    static let failed = 0.1
    static let dangerButton = 0.13
    static let online = 0.07
}

/// Every colour a view can ask a theme for. The first group are the palette's own roles; the text roles keep
/// 4.5:1 on the surfaces they sit on; the last group are translucent washes of the text colour.
enum ThemeRoleName: Sendable {
    case canvas, surface, raised, overlay, border
    case ink, muted, placeholder
    case accent, onAccent, accentSurface, accentText
    case warning, warningSurface, warningText
    case danger, dangerSurface, dangerText
    case bubble, bubbleInk, code, codeInk
    case hairline, fillSoft, fillSofter
}

extension ThemeSwatch {
    /// The opaque colour for a role. The translucent roles answer with the text colour they are made from.
    func rgb(_ role: ThemeRoleName) -> ThemeRGB {
        switch role {
        case .canvas: return canvas
        case .surface: return surface
        case .raised: return surfaceRaised
        case .overlay: return surfaceOverlay
        case .border: return border
        case .ink, .hairline, .fillSoft, .fillSofter: return text
        case .muted: return mutedText
        case .placeholder: return placeholder
        case .accent: return accent
        case .onAccent: return accentForeground
        case .accentSurface: return accentSurface
        case .accentText: return accentText
        case .warning: return warning
        case .warningSurface: return warningSurface
        case .warningText: return warningText
        case .danger: return error
        case .dangerSurface: return errorSurface
        case .dangerText: return dangerText
        case .bubble: return messageSurface
        case .bubbleInk: return messageForeground
        case .code: return codeBackground
        case .codeInk: return codeForeground
        }
    }
    func color(_ role: ThemeRoleName) -> Color {
        switch role {
        case .hairline: return text.color.opacity(0.1)
        case .fillSoft: return text.color.opacity(0.07)
        case .fillSofter: return text.color.opacity(0.045)
        default: return rgb(role).color
        }
    }
    /// A surface with a role laid over it, solid. Cards tinted this way keep their text readable (see `Tint`).
    func tinted(_ base: ThemeRoleName, with role: ThemeRoleName, _ amount: Double) -> Color {
        rgb(base).mixed(with: rgb(role), amount).color
    }
}

/// A theme role as a shape style: it resolves against the theme and appearance where it is drawn, so changing
/// either repaints every view that uses it.
struct ThemeRole: ShapeStyle {
    let name: ThemeRoleName
    let amount: Double
    init(_ name: ThemeRoleName, amount: Double = 1) {
        self.name = name
        self.amount = amount
    }
    func resolve(in environment: EnvironmentValues) -> Color {
        let pair = environment.sottoResolvedPalette ?? ThemePalettes.resolvedPalette(environment.sottoThemeID)
        let color = pair.resolved(dark: environment.colorScheme == .dark).color(name)
        return amount == 1 ? color : color.opacity(amount)
    }
    /// The same role, more translucent. Stays a `ThemeRole`, so it mixes with other roles in a conditional.
    func opacity(_ value: Double) -> ThemeRole { ThemeRole(name, amount: amount * value) }
    /// Nothing at all, for the other side of a conditional.
    static let clear = ThemeRole(.canvas, amount: 0)
}

/// The theme's roles under the names the views use. The first group are the names the app used before the Glow
/// look; they keep working and map onto the theme.
enum Palette {
    static let canvas = ThemeRole(.canvas)
    static let surface = ThemeRole(.surface)
    static let raised = ThemeRole(.raised)
    /// A step past `raised`, for what is drawn on a card, which is itself the raised surface.
    static let overlay = ThemeRole(.overlay)
    static let ink = ThemeRole(.ink)
    static let muted = ThemeRole(.muted)
    static let border = ThemeRole(.border)
    static let hairline = ThemeRole(.hairline)
    static let accent = ThemeRole(.accent)
    static let bubble = ThemeRole(.bubble)
    static let bubbleInk = ThemeRole(.bubbleInk)
    static let warning = ThemeRole(.warning)
    static let danger = ThemeRole(.danger)

    static let placeholder = ThemeRole(.placeholder)
    static let onAccent = ThemeRole(.onAccent)
    static let accentText = ThemeRole(.accentText)
    static let warningText = ThemeRole(.warningText)
    static let dangerText = ThemeRole(.dangerText)
    static let code = ThemeRole(.code)
    static let codeInk = ThemeRole(.codeInk)
    static let fillSoft = ThemeRole(.fillSoft)
    static let fillSofter = ThemeRole(.fillSofter)
}

// MARK: - Type, spacing and radii

/// The type scale. Sizes follow their text style, so Dynamic Type and the text-size step scale them together.
enum TextScale {
    case caption, small, body, lead, title, display
    var size: CGFloat {
        switch self {
        case .caption: return 12
        case .small: return 13.5
        case .body: return 15.5
        case .lead: return 17
        case .title: return 21
        case .display: return 28
        }
    }
    var style: Font.TextStyle {
        switch self {
        case .caption: return .caption
        case .small: return .footnote
        case .body: return .body
        case .lead: return .body
        case .title: return .title3
        case .display: return .title
        }
    }
}

/// Pre-built `Font` values for the type scale so `.font(.sotto(...))` avoids constructing custom font descriptors on
/// every view body evaluation.
private enum SottoFonts {
    static let isUrdu = Interface.languageCode == "ur"
    private static func make(_ scale: TextScale, _ weight: Font.Weight) -> Font {
        Font.figtree(scale.size, scale.style, weight)
    }
    static let captionRegular = make(.caption, .regular)
    static let captionSemibold = make(.caption, .semibold)
    static let captionBold = make(.caption, .bold)
    static let smallRegular = make(.small, .regular)
    static let smallSemibold = make(.small, .semibold)
    static let smallBold = make(.small, .bold)
    static let bodyRegular = make(.body, .regular)
    static let bodySemibold = make(.body, .semibold)
    static let bodyBold = make(.body, .bold)
    static let leadRegular = make(.lead, .regular)
    static let leadSemibold = make(.lead, .semibold)
    static let leadBold = make(.lead, .bold)
    static let titleRegular = make(.title, .regular)
    static let titleSemibold = make(.title, .semibold)
    static let titleBold = make(.title, .bold)
    static let displayRegular = make(.display, .regular)
    static let displaySemibold = make(.display, .semibold)
    static let displayBold = make(.display, .bold)
}

extension Font {
    /// Figtree at a step of the type scale.
    static func sotto(_ scale: TextScale, _ weight: Font.Weight = .regular) -> Font {
        switch (scale, weight) {
        case (.caption, .bold), (.caption, .heavy), (.caption, .black): return SottoFonts.captionBold
        case (.caption, .semibold), (.caption, .medium): return SottoFonts.captionSemibold
        case (.caption, _): return SottoFonts.captionRegular
        case (.small, .bold), (.small, .heavy), (.small, .black): return SottoFonts.smallBold
        case (.small, .semibold), (.small, .medium): return SottoFonts.smallSemibold
        case (.small, _): return SottoFonts.smallRegular
        case (.body, .bold), (.body, .heavy), (.body, .black): return SottoFonts.bodyBold
        case (.body, .semibold), (.body, .medium): return SottoFonts.bodySemibold
        case (.body, _): return SottoFonts.bodyRegular
        case (.lead, .bold), (.lead, .heavy), (.lead, .black): return SottoFonts.leadBold
        case (.lead, .semibold), (.lead, .medium): return SottoFonts.leadSemibold
        case (.lead, _): return SottoFonts.leadRegular
        case (.title, .bold), (.title, .heavy), (.title, .black): return SottoFonts.titleBold
        case (.title, .semibold), (.title, .medium): return SottoFonts.titleSemibold
        case (.title, _): return SottoFonts.titleRegular
        case (.display, .bold), (.display, .heavy), (.display, .black): return SottoFonts.displayBold
        case (.display, .semibold), (.display, .medium): return SottoFonts.displaySemibold
        case (.display, _): return SottoFonts.displayRegular
        }
    }
    /// Figtree at a step of the type scale, `times` larger: the conversation held sideways on the Duo (`proseScale`).
    static func sotto(_ scale: TextScale, _ weight: Font.Weight = .regular, times: CGFloat) -> Font {
        .figtree(scale.size * times, scale.style, weight)
    }
    /// Figtree draws Latin only. Every other script falls through, glyph by glyph, to the iPhone's own fonts, which
    /// the root's typesetting language points at the interface language (ADR-0123). Urdu is set in the iPhone's
    /// Nastaliq face, the way Urdu is written, rather than the Naskh shapes the fallback would give it.
    static func figtree(_ size: CGFloat, _ style: Font.TextStyle, _ weight: Font.Weight = .regular) -> Font {
        .custom(figtreeFace(weight), size: size, relativeTo: style)
    }
    /// The face `figtree` draws a weight in.
    static func figtreeFace(_ weight: Font.Weight) -> String {
        let bold: Bool
        let face: String
        switch weight {
        case .bold, .heavy, .black: face = "Figtree-Bold"; bold = true
        case .semibold, .medium: face = "Figtree-SemiBold"; bold = true
        default: face = "Figtree-Regular"; bold = false
        }
        if SottoFonts.isUrdu { return bold ? "NotoNastaliqUrdu-Bold" : "NotoNastaliqUrdu" }
        return face
    }
    static let mono = Font.system(.subheadline, design: .monospaced)
}

extension UIFont {
    /// Figtree as `Font.figtree` draws it, for a text view, scaled to the text size in `traits`.
    static func figtree(_ size: CGFloat, _ style: UIFont.TextStyle, _ weight: Font.Weight = .regular, traits: UITraitCollection) -> UIFont {
        let base = UIFont(name: Font.figtreeFace(weight), size: size) ?? .systemFont(ofSize: size)
        return UIFontMetrics(forTextStyle: style).scaledFont(for: base, compatibleWith: traits)
    }
}

/// An SF Symbol's size that grows with the text size, as a symbol does when it takes a text style, so an icon beside
/// words keeps step with them (#1858). At the default text size it is the size given. Glyphs drawn inside a control
/// or a tile of fixed size, such as Send, a close button or a row's round mark, keep a fixed font instead.
private struct IconFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    private let weight: Font.Weight
    init(size: CGFloat, weight: Font.Weight, relativeTo style: Font.TextStyle) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
        self.weight = weight
    }
    func body(content: Content) -> some View { content.font(.system(size: size, weight: weight)) }
}

extension View {
    func iconFont(_ size: CGFloat, weight: Font.Weight = .regular, relativeTo style: Font.TextStyle = .body) -> some View {
        modifier(IconFont(size: size, weight: weight, relativeTo: style))
    }
}

/// The spacing scale.
enum Space {
    static let s1: CGFloat = 4
    static let s2: CGFloat = 8
    static let s3: CGFloat = 12
    static let s4: CGFloat = 16
    static let s5: CGFloat = 20
    static let s6: CGFloat = 24
    static let s7: CGFloat = 32
    static let s8: CGFloat = 44
    /// A page's side margin.
    static let gutter: CGFloat = 20
    /// Spacing that density tightens: rows, messages, lists and steps.
    static func dense(_ value: CGFloat, _ density: PhoneDensity) -> CGFloat { value * density.factor }
}

/// At regular width, the iPhone Duo unfolded, a conversation keeps a reading width in the middle of the screen
/// instead of running the width of it. At compact width it changes nothing.
private struct ReadingWidth: ViewModifier {
    var on = true
    @Environment(\.horizontalSizeClass) private var sizeClass
    static let width: CGFloat = 680
    func body(content: Content) -> some View {
        let regular = on && sizeClass == .regular
        content.frame(maxWidth: regular ? Self.width : nil).frame(maxWidth: regular ? .infinity : nil)
    }
}
extension View {
    /// The reading width, or, `on: false`, the whole width, as the unfolded Duo's columns of cards take.
    func readingWidth(on: Bool = true) -> some View { modifier(ReadingWidth(on: on)) }
}

enum Radius {
    static let sm: CGFloat = 10
    static let md: CGFloat = 14
    static let lg: CGFloat = 20
    static let xl: CGFloat = 28
}

extension PhoneDensity {
    var factor: CGFloat { self == .compact ? 0.62 : 1 }
}

extension PhoneAppearance {
    /// Nil follows the iPhone.
    var scheme: ColorScheme? {
        switch self {
        case .dark: return .dark
        case .light: return .light
        case .system: return nil
        }
    }
}

extension PhoneTextSize {
    /// The smallest size a step gives, whatever the iPhone's own size. Larger keeps what the earlier Larger text switch
    /// gave (at least extra extra extra large), and the steps stay in order at every system size.
    private var least: DynamicTypeSize? {
        switch self {
        case .large: return .xLarge
        case .larger: return .xxxLarge
        case .largest: return .accessibility1
        case .smaller, .standard: return nil
        }
    }
    /// The iPhone's own size moved by this step. Smaller never shrinks an accessibility size iOS asks for.
    func applied(to system: DynamicTypeSize) -> DynamicTypeSize {
        let sizes = DynamicTypeSize.allCases
        guard let index = sizes.firstIndex(of: system) else { return system }
        if offset < 0 && system.isAccessibilitySize { return system }
        var target = min(max(index + offset, 0), sizes.count - 1)
        if let least, let floor = sizes.firstIndex(of: least) { target = max(target, floor) }
        return sizes[target]
    }
}

/// Applies this iPhone's display preferences to everything under it: theme, appearance, text size, density and glow.
/// Nothing here changes a computer's settings.
struct PhoneDisplayPreferences: ViewModifier {
    @AppStorage(PhonePreferenceKey.theme) private var themeID = ThemePalettes.defaultID
    @AppStorage(PhonePreferenceKey.appearance) private var appearance = PhoneAppearance.dark.rawValue
    @AppStorage(PhonePreferenceKey.textSize) private var textSize = ""
    @AppStorage(PhonePreferenceKey.legacyLargerText) private var legacyLarger = false
    @AppStorage(PhonePreferenceKey.density) private var density = PhoneDensity.comfortable.rawValue
    @AppStorage(PhonePreferenceKey.glow) private var glow = PhoneGlow.standard
    @Environment(\.dynamicTypeSize) private var systemSize
    func body(content: Content) -> some View {
        let resolved = ThemePalettes.resolvedPalette(themeID)
        let palette = resolved.palette
        let size = PhoneTextSize.resolve(textSize, legacyLarger: legacyLarger)
        return content
            .environment(\.sottoThemeID, palette.id)
            .environment(\.sottoResolvedPalette, resolved)
            .environment(\.sottoDensity, PhoneDensity(rawValue: density) ?? .comfortable)
            .environment(\.sottoGlow, PhoneGlow(glow))
            .tint(palette.adaptive(.accent))
            .preferredColorScheme((PhoneAppearance(rawValue: appearance) ?? .dark).scheme)
            .dynamicTypeSize(size.applied(to: systemSize))
    }
}

// MARK: - Lights

/// A small status light with a soft halo. Accent for working or online, warning for needs you, danger for
/// failed or unreachable, an empty ring for quiet. A breathing light slows to still under Reduce Motion. A finished light
/// is a larger disc with a check in it, so a thread that just finished can't pass for one at work; it keeps the halo and
/// still takes only the dot's room.
struct Light: View, Equatable {
    enum Tone { case accent, warning, danger, off }
    let tone: Tone
    var size: CGFloat = 8
    var breathing = false
    var finished = false
    @Environment(\.sottoTheme) private var theme
    @Environment(\.sottoGlow) private var glow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.duoLayout) private var duo
    @Environment(\.colorScheme) private var scheme
    static func == (a: Self, b: Self) -> Bool {
        a.tone == b.tone && a.size == b.size && a.breathing == b.breathing && a.finished == b.finished
    }
    var body: some View {
        Group {
            if tone == .off {
                Circle().strokeBorder(theme.color(.muted), lineWidth: 1.5)
            } else if finished {
                let disc = max(size * 1.75, 14)
                ZStack {
                    Circle().fill(color)
                    Image(systemName: "checkmark").font(.system(size: disc * 0.55, weight: .heavy)).foregroundStyle(theme.color(.onAccent))
                }
                .frame(width: disc, height: disc)
                .background {
                    if glow.shows {
                        let reach = Light.haloRadius(disc, glow, reach: haloReach)
                        Circle()
                            .fill(RadialGradient(colors: [color.opacity(glow.alpha(Light.haloStrength)), color.opacity(0)], center: .center,
                                                 startRadius: disc * 0.3, endRadius: reach))
                            .frame(width: reach * 2, height: reach * 2)
                    }
                }
            } else if moving {
                // The same dot and halo drawn by Core Animation, which breathes it without the app's help.
                BreathingLight(color: theme.rgb(role), glow: glow, reach: haloReach)
                    .allowsHitTesting(false)
            } else {
                // A gradient halo rather than a shadow: it costs nothing to move or fade.
                Circle().fill(color)
                    .background {
                        if glow.shows {
                            let reach = Light.haloRadius(size, glow, reach: haloReach)
                            Circle()
                                .fill(RadialGradient(colors: [color.opacity(glow.alpha(Light.haloStrength)), color.opacity(0)], center: .center,
                                                     startRadius: size * 0.3, endRadius: reach))
                                .frame(width: reach * 2, height: reach * 2)
                        }
                    }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
    private var moving: Bool { breathing && !reduceMotion && tone != .off && !DebugFlags.still }
    /// At the standard glow the halo reaches as far past the dot as the shadow it replaced did (about 13 points, whatever
    /// the dot's size), starting a little softer than the dot so the core stays the dot itself.
    static let haloStrength = 0.45
    /// `reach` scales how far the halo runs past the dot.
    static func haloRadius(_ size: CGFloat, _ glow: PhoneGlow, reach: CGFloat = 1) -> CGFloat {
        size / 2 + CGFloat(glow.radius(13)) * reach
    }
    /// On the Duo in light the halo keeps its core and ends close to the dot, about 4 points past it at the standard glow
    /// rather than 13, so a dot reads as a light rather than a cloud on the pale room; dark keeps the full reach (Zach's
    /// round 6 pick A, November 10, 2026).
    private var haloReach: CGFloat { duo != .none && scheme == .light ? 0.3 : 1 }
    private var role: ThemeRoleName {
        switch tone {
        case .accent: return .accent
        case .warning: return .warning
        case .danger: return .danger
        case .off: return .muted
        }
    }
    private var color: Color { theme.color(role) }
}

/// A breathing light: the dot and its halo shrink to 0.88 and dim to 0.55 and back, 1.3 seconds each way.
private struct BreathingLight: UIViewRepresentable {
    let color: ThemeRGB
    let glow: PhoneGlow
    let reach: CGFloat
    func makeUIView(context: Context) -> LightLoopView { LightLoopView(frame: .zero) }
    func updateUIView(_ view: LightLoopView, context: Context) {
        view.paint(color, glow: glow, reach: reach)
        view.running = true
    }
}

/// `Light`'s dot and halo as layers. The halo is the same radial fade as a still light's (`Light.haloStrength` of the
/// colour at 0.3 of the dot's size out to clear at `Light.haloRadius`, both scaled by the glow), so a breathing light
/// looks like a still one. With no glow the halo layer is removed.
final class LightLoopView: LoopingView {
    private let halo = CAGradientLayer()
    private let dot = CALayer()
    override init(frame: CGRect) {
        super.init(frame: frame)
        halo.type = .radial
        halo.startPoint = CGPoint(x: 0.5, y: 0.5)
        halo.endPoint = CGPoint(x: 1, y: 1)
        stage.layer.addSublayer(dot)
    }
    required init?(coder: NSCoder) { fatalError("LightLoopView is made in code") }
    private var painted: ThemeRGB?
    private var glow = PhoneGlow(PhoneGlow.standard)
    private var reach: CGFloat = 1
    func paint(_ color: ThemeRGB, glow: PhoneGlow, reach: CGFloat) {
        // A layer given its colours again, even the same ones, is drawn again; the view around it redraws far more often.
        guard color != painted || glow != self.glow || reach != self.reach else { return }
        let reaches = glow != self.glow || reach != self.reach
        painted = color
        self.glow = glow
        self.reach = reach
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.backgroundColor = color.uiColor(1).cgColor
        // With no glow there is no halo layer at all.
        if !glow.shows {
            halo.removeFromSuperlayer()
        } else if halo.superlayer == nil {
            stage.layer.insertSublayer(halo, below: dot)
        }
        halo.colors = [color.uiColor(glow.alpha(Light.haloStrength)).cgColor, color.uiColor(0).cgColor]
        CATransaction.commit()
        if reaches { setNeedsLayout() }
    }
    override func layoutStage() {
        let side = min(bounds.width, bounds.height)
        dot.frame = CGRect(x: bounds.midX - side / 2, y: bounds.midY - side / 2, width: side, height: side)
        dot.cornerRadius = side / 2
        let radius = Light.haloRadius(side, glow, reach: reach)
        halo.frame = CGRect(x: bounds.midX - radius, y: bounds.midY - radius, width: radius * 2, height: radius * 2)
        halo.locations = [NSNumber(value: Double(side * 0.3 / radius)), NSNumber(value: 1.0)]
    }
    override func makeLoops() -> [String: CAAnimation] {
        [
            "breathe-scale": Loops.basic("transform.scale", from: NSNumber(value: 1.0), to: NSNumber(value: 0.88), duration: 1.3, autoreverses: true),
            "breathe-opacity": Loops.basic("opacity", from: NSNumber(value: 1.0), to: NSNumber(value: 0.55), duration: 1.3, autoreverses: true)
        ]
    }
}

/// A thread's state as a light: warm when it needs you, breathing accent while it works, danger when it failed.
struct StatusDot: View, Equatable {
    let state: ThreadState
    var size: CGFloat = 8
    var body: some View { Light(tone: tone, size: size, breathing: state.workInProgress).equatable() }
    private var tone: Light.Tone {
        switch state {
        case .needsAnswer, .asked: return .warning
        case .working, .waiting, .compacting: return .accent
        case .failed: return .danger
        case .done: return .off
        }
    }
}

/// Whether a computer can be reached: accent when online, danger when it can't be, an empty ring while connecting.
struct ComputerDot: View, Equatable {
    let status: ComputerStatus
    var size: CGFloat = 8
    var body: some View { Light(tone: tone, size: size).equatable() }
    private var tone: Light.Tone {
        switch status {
        case .online: return .accent
        case .unreachable: return .danger
        case .connecting: return .off
        }
    }
}

// MARK: - Elapsed time

enum Elapsed {
    /// "8s", "4m 07s", "1h 03m", in the interface language's own short units (ADR-0123).
    static func words(_ seconds: TimeInterval) -> String { StepRun.clock(Int(seconds)) }
}

// MARK: - Interface direction and type (ADR-0123)

extension View {
    /// Paragraph text Sotto writes (a description, an explanation, a notice's body) starts from the right edge of
    /// its own box in Arabic and Urdu. The window around it keeps its English layout, so put this on the text, after
    /// any frame that should flip with it. Short labels, code, paths, pairing codes and the terminal never take it.
    func paragraphDirection() -> some View {
        environment(\.layoutDirection, Interface.rightToLeft ? .rightToLeft : .leftToRight)
    }
}

extension Text {
    /// A heading's tight Figtree tracking, off for the scripts it would break: joined, Indic, Chinese and Japanese.
    func headingTracking(_ amount: CGFloat) -> Text {
        tracking(Interface.keepsTracking ? amount : 0)
    }
}

/// Time since a moment, ticking each second. Anchored to `since` so parent redraws never reset its schedule.
struct ElapsedText: View, Equatable {
    let since: Date
    var body: some View {
        TimelineView(.periodic(from: since, by: 1)) { context in
            Text(Elapsed.words(context.date.timeIntervalSince(since)))
        }
    }
}

// MARK: - Wash

/// The light at the top of a page, mixed from the theme's accent into the canvas. It warms while anything needs
/// the user and drifts slowly; under Reduce Motion it holds still.
struct Wash: View, Equatable {
    enum Tone { case normal, quiet, failed }
    var warm = false
    var tone: Tone = .normal
    var height: CGFloat = 520
    /// Whether it drifts. A sheet's wash holds still: drifting behind the New thread sheet's folder filter, Return failed
    /// to close the filter's keyboard in four of five CI runs, and never with the loops stopped.
    var drifts = true
    @Environment(\.sottoTheme) private var theme
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    static func == (a: Self, b: Self) -> Bool {
        a.warm == b.warm && a.tone == b.tone && a.height == b.height && a.drifts == b.drifts
    }
    var body: some View {
        // Drawn by Core Animation, which also drifts it, so the app does nothing while it moves.
        WashCanvas(primary: primary, secondary: secondary, warmth: warmth, warm: warm, drifting: drifting)
            .frame(height: height)
            .clipped()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
    private var drifting: Bool { drifts && !reduceMotion && !DebugFlags.still }
    private var dark: Bool { scheme == .dark }
    private var primary: UIColor {
        switch tone {
        case .normal: return theme.rgb(.accent).uiColor(dark ? 0.34 : 0.22)
        case .quiet: return theme.rgb(.accent).uiColor(0.16)
        case .failed: return theme.rgb(.danger).uiColor(0.16)
        }
    }
    private var secondary: UIColor {
        theme.rgb(.accent).uiColor(tone == .normal ? (dark ? 0.16 : 0.11) : 0.08)
    }
    private var warmth: UIColor { theme.rgb(.warning).uiColor(dark ? 0.22 : 0.2) }
}

/// The wash as layers. Takes resolved colours; new ones repaint it without restarting the drift.
private struct WashCanvas: UIViewRepresentable {
    let primary: UIColor
    let secondary: UIColor
    let warmth: UIColor
    let warm: Bool
    let drifting: Bool
    func makeUIView(context: Context) -> WashLoopView { WashLoopView(frame: .zero) }
    func updateUIView(_ view: WashLoopView, context: Context) {
        view.paint(primary: primary, secondary: secondary, warmth: warmth)
        view.showWarmth(warm)
        view.running = drifting
    }
}

/// The wash's three soft ellipses, each a radial gradient from its colour to clear at `fade` of its radii. Centres and
/// radii are fractions of the view's width and height. The warm one fades in and out over 1.6 seconds. While running,
/// the whole picture drifts: 26 seconds each way to 7% larger from its top edge, 3% of its width left and 2% of its
/// height down.
final class WashLoopView: LoopingView {
    private let primaryBlob = CAGradientLayer()
    private let secondaryBlob = CAGradientLayer()
    private let warmBlob = CAGradientLayer()
    private var warmShown: Bool? = nil
    override init(frame: CGRect) {
        super.init(frame: frame)
        // The drift grows the picture past the frame, so it is clipped there.
        clipsToBounds = true
        warmBlob.opacity = 0
        let blobs: [(CAGradientLayer, Double)] = [(primaryBlob, 0.72), (secondaryBlob, 0.72), (warmBlob, 0.70)]
        for (blob, fade) in blobs {
            blob.type = .radial
            blob.startPoint = CGPoint(x: 0.5, y: 0.5)
            blob.endPoint = CGPoint(x: 1, y: 1)
            blob.locations = [NSNumber(value: 0.0), NSNumber(value: fade)]
            stage.layer.addSublayer(blob)
        }
    }
    required init?(coder: NSCoder) { fatalError("WashLoopView is made in code") }
    private var painted: (UIColor, UIColor, UIColor)?
    func paint(primary: UIColor, secondary: UIColor, warmth: UIColor) {
        // A layer given its colours again, even the same ones, is drawn again; the view around it redraws far more often.
        if let painted, painted.0 == primary, painted.1 == secondary, painted.2 == warmth { return }
        painted = (primary, secondary, warmth)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        primaryBlob.colors = [primary.cgColor, primary.withAlphaComponent(0).cgColor]
        secondaryBlob.colors = [secondary.cgColor, secondary.withAlphaComponent(0).cgColor]
        warmBlob.colors = [warmth.cgColor, warmth.withAlphaComponent(0).cgColor]
        CATransaction.commit()
    }
    /// Shows or hides the warm blob: at once the first time, then easing over 1.6 seconds from wherever it is.
    func showWarmth(_ warm: Bool) {
        if warmShown == warm { return }
        let first = warmShown == nil
        warmShown = warm
        let target: Float = warm ? 1 : 0
        let from: Float = warmBlob.presentation()?.opacity ?? warmBlob.opacity
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        warmBlob.opacity = target
        CATransaction.commit()
        if first { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = NSNumber(value: from)
        fade.toValue = NSNumber(value: target)
        fade.duration = 1.6
        fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        warmBlob.add(fade, forKey: "warmth")
    }
    override func layoutStage() {
        let width = bounds.width
        let tall = bounds.height
        place(primaryBlob, center: CGPoint(x: width * 0.116, y: 0), radii: CGSize(width: width * 0.72, height: tall * 0.52))
        place(secondaryBlob, center: CGPoint(x: width * 0.956, y: tall * 0.06), radii: CGSize(width: width * 0.576, height: tall * 0.44))
        place(warmBlob, center: CGPoint(x: width * 0.932, y: tall * 0.02), radii: CGSize(width: width * 0.552, height: tall * 0.40))
    }
    private func place(_ blob: CALayer, center: CGPoint, radii: CGSize) {
        blob.frame = CGRect(x: center.x - radii.width, y: center.y - radii.height, width: radii.width * 2, height: radii.height * 2)
    }
    override var loopSignature: [CGFloat] { [bounds.width, bounds.height] }
    override func makeLoops() -> [String: CAAnimation] {
        // SwiftUI's scale from the top edge then offset, as one transform about the stage's centre: growing by
        // `scale` from the top moves the centre down by half the growth in height.
        let scale: CGFloat = 1.07
        let shiftX = -bounds.width * 0.03
        let shiftY = bounds.height * (scale - 1) / 2 + bounds.height * 0.02
        let drifted = CATransform3DScale(CATransform3DMakeTranslation(shiftX, shiftY, 0), scale, scale, 1)
        return ["drift": Loops.basic("transform", from: NSValue(caTransform3D: CATransform3DIdentity), to: NSValue(caTransform3D: drifted),
                                     duration: 26, autoreverses: true)]
    }
}

// MARK: - A tab page that scrolls as one sheet

/// A tab's page: the wash, the heading, its controls and the content all scroll together as one sheet, with no
/// compact bar. Once the page moves, content fades out under the status bar so text never meets the clock, except on the
/// Duo held upright, where it runs on to the screen's edge (`StatusBarFade`). A second
/// press on the page's tab scrolls it back to its top.
/// Apply `.refreshable` and `.scrollDismissesKeyboard` to the page; the scroll view inside reads them.
struct SheetPage<Content: View>: View {
    var warm = false
    var washTone: Wash.Tone = .normal
    var washHeight: CGFloat = 520
    let content: Content
    /// How far the ground fades in under the status bar, held here without watching it: only the fade redraws.
    @State private var topFade = TopFade()
    @Environment(\.pageTop) private var topRequest
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.duoLayout) private var duo
    init(warm: Bool = false, washTone: Wash.Tone = .normal, washHeight: CGFloat = 520, @ViewBuilder content: () -> Content) {
        self.warm = warm
        self.washTone = washTone
        self.washHeight = washHeight
        self.content = content()
    }
    var body: some View {
        let _ = BenchProbe.body("SheetPage")
        VStack(spacing: 0) {
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Color.clear.frame(height: 0).id(sheetPageTop)
                        content
                    }
                    // The unfolded Duo's wide page keeps a wider margin, as its columns and reading width do.
                    .padding(.horizontal, duo.sideways || duo == .upright ? Space.s6 : Space.gutter)
                    .padding(.bottom, Space.s8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(alignment: .top) {
                        // Reaches up under the status bar, so at rest the wash meets the top edge, and on the iPhone Duo
                        // on under the strip beside the page, where the tabs stand, so the strip is the page's own.
                        Wash(warm: warm, tone: washTone, height: washHeight + 160).equatable().offset(y: -160)
                            .padding(.leading, -duo.strip.leading).padding(.trailing, -duo.strip.trailing)
                    }
                    .background(alignment: .top) {
                        // How far the content has moved up from rest, read against the page's own top.
                        GeometryReader { proxy in
                            Color.clear.onChange(of: proxy.frame(in: .named("sheet-page")).minY) { _, top in topFade.moved(-top) }
                        }
                        .frame(height: 0)
                    }
                }
                // On the Duo the page reaches every edge of the screen (Zach, November 1, 2026): the wash goes out sideways
                // into the strip or under the rail, and the page runs on under the status bar to the screen's top edge, and
                // under the home indicator, rather than stopping at the safe area and leaving a band of plain ground above
                // and below it.
                .scrollClipDisabled(duo.strip.leading + duo.strip.trailing > 0)
                .clipShape(WiderRect(leading: duo.strip.leading, trailing: duo.strip.trailing,
                                     vertical: duo.strip.leading + duo.strip.trailing > 0 ? 1000 : 0))
                .onChange(of: topRequest) {
                    withAnimation(reduceMotion ? nil : .snappy) { reader.scrollTo(sheetPageTop, anchor: .top) }
                }
            }
        }
        .coordinateSpace(.named("sheet-page"))
        .pageGround()
        .overlay(alignment: .top) { TopFadeView(fade: topFade) }
    }
}

/// How far a page's ground fades in under the status bar: clear at the page's top and whole once the page has moved 24
/// points. Published to the fade alone, so the page under it never redraws for it: a change here costs one small view,
/// where a `SheetPage` that read it ran again and could draw its whole list again, at a scroll's start and end (#2100).
final class TopFade: ObservableObject {
    @Published private(set) var amount: CGFloat = 0
    /// `travelled` is how far the page has moved up from its top.
    func moved(_ travelled: CGFloat) {
        let next = min(1, max(0, travelled / 24))
        if next != amount { amount = next }
    }
}

/// The page's ground under the status bar, as much of it as the page's travel calls for.
struct TopFadeView: View {
    @ObservedObject var fade: TopFade
    var body: some View { StatusBarFade().opacity(fade.amount) }
}

/// A rectangle reaching past its frame on either side by these widths, and no further up or down.
private struct WiderRect: Shape {
    let leading: CGFloat
    let trailing: CGFloat
    /// How far past its top and bottom edges it reaches too.
    var vertical: CGFloat = 0
    func path(in rect: CGRect) -> Path {
        Path(CGRect(x: rect.minX - leading, y: rect.minY - vertical, width: rect.width + leading + trailing,
                    height: rect.height + vertical * 2))
    }
}

/// The scroll target at the very top of a `SheetPage`.
private let sheetPageTop = "sheet-page-top"

/// The page's ground fading in under the status bar: solid over the clock and clear 10 points below the status bar.
/// A strip at the top of the safe area carries it as a background that reaches up through the status bar, so its
/// height follows the status bar's without reading it. It used to take its height from the inset a `GeometryReader`
/// read while ignoring the safe area itself, and scrolled text ran under the clock on every tab page (#1851). Watcher's
/// page uses it too, where it meets the status bar.
///
/// On the unfolded Duo held upright the page runs on under the status bar to the screen's top edge, as it does folded
/// and sideways, where the clock stands in the strip and the safe area starts at the top: only the 10 points at the edge
/// fade, and what scrolls up passes under the clock in the corner (Zach's pick B, November 10, 2026). The fade as tall as
/// the status bar read there as a band cutting the page off under the rail's top.
struct StatusBarFade: View {
    @Environment(\.duoLayout) private var duo
    var body: some View {
        Group {
            if duo == .upright {
                VStack(spacing: 0) {
                    fade.frame(height: 10)
                    Spacer(minLength: 0)
                }
                .ignoresSafeArea(edges: .top)
            } else {
                Color.clear
                    .frame(maxWidth: .infinity)
                    .frame(height: 10)
                    .background { fade.ignoresSafeArea(edges: .top) }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
    private var fade: some View {
        PageGround()
            .mask(LinearGradient(stops: [
                Gradient.Stop(color: .black, location: 0.62),
                Gradient.Stop(color: .clear, location: 1)
            ], startPoint: .top, endPoint: .bottom))
    }
}

/// A page's big title, with an optional line under it and a control at the trailing edge.
struct PageHeading<Trailing: View>: View {
    let title: String
    var subtitle: String? = nil
    let trailing: Trailing
    init(_ title: String, subtitle: String? = nil, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.subtitle = subtitle
        self.trailing = trailing()
    }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            HStack(alignment: .center, spacing: Space.s3) {
                Text(title).font(.sotto(.display, .bold)).headingTracking(-0.6).foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: Space.s2)
                trailing
            }
            .frame(minHeight: 52)
            if let subtitle {
                Text(subtitle).font(.sotto(.small)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                    .paragraphDirection()
            }
        }
    }
}

extension PageHeading where Trailing == EmptyView {
    init(_ title: String, subtitle: String? = nil) {
        self.init(title, subtitle: subtitle) { EmptyView() }
    }
}

// MARK: - Glass

/// What a page stands on: the canvas, or under Glass the room's tint over Glass's backdrop (ADR-0150). The backdrop is
/// laid across the whole screen wherever a page is cut from it, so pages, the tabs' bar and the status bar's fade meet
/// without a seam.
struct PageGround: View {
    @Environment(\.sottoGlass) private var glass
    @Environment(\.sottoScreen) private var screen
    var body: some View {
        if let glass {
            GeometryReader { proxy in
                let frame = proxy.frame(in: .global)
                let width = max(frame.width, 1), height = max(frame.height, 1)
                LinearGradient(colors: glass.backdrop.map(\.color),
                               startPoint: UnitPoint(x: -frame.minX / width, y: -frame.minY / height),
                               endPoint: UnitPoint(x: (screen.width - frame.minX) / width, y: (screen.height - frame.minY) / height))
                    .overlay(glass.room.fill)
            }
        } else {
            Rectangle().fill(Palette.canvas)
        }
    }
}

extension View {
    /// The page's ground behind this view, reaching under the safe areas.
    func pageGround() -> some View {
        background { PageGround().ignoresSafeArea().accessibilityHidden(true) }
    }

    /// A ground of the caller's behind a bar at the bottom of a sheet: clear `reach` points above the bar, solid from its
    /// top down to the screen's edge, so what scrolls under the bar fades out before it reaches it (#1847). A page's reply
    /// box has none: it floats over the conversation, as the desktop's composer does (Zach, October 31, 2026).
    func dockFade<Ground: View>(reach: CGFloat = Space.s4, @ViewBuilder ground: () -> Ground) -> some View {
        let fill = ground()
        return background(alignment: .top) {
            fill
                .mask {
                    VStack(spacing: 0) {
                        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: reach)
                        Rectangle()
                    }
                }
                .padding(.top, -reach)
                // Into the side safe areas too, so a dock that runs into the folded Duo's strip has its ground there.
                .ignoresSafeArea(edges: [.bottom, .horizontal])
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// Frosted glass: a material with a translucent tint of the surface and a hairline highlight. Under Reduce
/// Transparency it is a solid surface. Under the Glass theme on iOS 26 and later it is the system's own Liquid Glass,
/// tinted as much as the frosted glass is, so its words read the same.
struct GlassSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    var strong = false
    @Environment(\.sottoTheme) private var theme
    @Environment(\.sottoGlass) private var glass
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @ViewBuilder func body(content: Content) -> some View {
        if glass != nil, #available(iOS 26, *) {
            content.glassEffect(.regular.tint(theme.color(strong ? .overlay : .surface).opacity(tintAmount)), in: shape)
        } else {
            frosted(content)
        }
    }
    private func frosted(_ content: Content) -> some View {
        content
            .background {
                if reduceTransparency {
                    shape.fill(theme.color(strong ? .overlay : .surface))
                } else {
                    shape.fill(.ultraThinMaterial)
                        .overlay(shape.fill(theme.color(strong ? .overlay : .surface).opacity(tintAmount)))
                }
            }
            .overlay(shape.strokeBorder(theme.color(.hairline), lineWidth: 1))
            .overlay(shape.strokeBorder(LinearGradient(colors: [highlight, highlight.opacity(0)], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.3)), lineWidth: 1))
    }
    private var tintAmount: Double {
        if strong { return scheme == .dark ? 0.76 : 0.8 }
        return scheme == .dark ? 0.58 : 0.68
    }
    private var highlight: Color {
        scheme == .dark ? theme.color(.ink).opacity(0.1) : theme.color(.surface).opacity(0.95)
    }
}

extension View {
    /// Frosted glass in a shape; `strong` for menus and toasts that float over busy content.
    func glass<S: InsettableShape>(in shape: S, strong: Bool = false) -> some View {
        modifier(GlassSurface(shape: shape, strong: strong))
    }
}

/// The reply box's ground: solid, a shade off the room, with a soft shadow under it so it floats over the conversation,
/// and no edge in any state. Under Glass on iOS 26 and later the system's Liquid Glass instead; before iOS 26 Glass gets
/// the solid box too, since its frosted glass has an edge.
struct ComposerSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    @Environment(\.sottoTheme) private var theme
    @Environment(\.sottoGlass) private var glass
    @Environment(\.colorScheme) private var scheme
    @Environment(\.duoLayout) private var duo
    @ViewBuilder func body(content: Content) -> some View {
        if glass != nil, #available(iOS 26, *) {
            content.glassEffect(.regular.tint(theme.color(.surface).opacity(scheme == .dark ? 0.58 : 0.68)), in: shape)
        } else {
            content
                // The room with a little of the ink over it, so the box is a shade off whatever the theme's room is.
                .background { shape.fill(theme.tinted(.canvas, with: .ink, inkOver)) }
                .softShadow(shape, color: Color.black.opacity(scheme == .dark ? 0.4 : 0.14), radius: 9, y: 4)
        }
    }
    /// How much of the ink is over the room. On the Duo in dark it is a step more, so the box stands off a table or card
    /// running under it, where it had almost the table's fill; the conversation still runs under it, with no fade or
    /// hairline (Zach's round 7 pick B, November 10, 2026).
    private var inkOver: Double {
        guard scheme == .dark else { return 0.055 }
        return duo != .none ? 0.13 : 0.08
    }
}

/// The reply box's measures, shared by a thread's and Watcher's: a card with the words on top and a row of round buttons
/// inside it under them, as in Claude's iPhone app (Zach, November 1, 2026).
enum ComposerMetrics {
    static let space = "composer-card"
    static let radius: CGFloat = 24
    /// From the card's leading edge to the words, and above them.
    static let wordsInset: CGFloat = 16
    static let wordsTop: CGFloat = 12
    /// Between the words and the row under them. The words take every press down to the row, and nothing in the row
    /// takes one above it, so a press at the foot of the words types rather than opening the model pill (Zach, November
    /// 1, 2026: it was 2 points, with the pill's press area reaching 5 more up into the words).
    static let wordsGap: CGFloat = 12
    /// Around the photos and files above the words.
    static let attachmentsInset: CGFloat = 6
    /// The row's round buttons (+, the mic, Send and Stop) and the settings pill: how tall they are drawn.
    static let button: CGFloat = 34
    /// From the card's edge to the row.
    static let rowInset: CGFloat = 8
    /// Between the row's buttons: wide enough that each keeps all 44 points of its press area, so a press between Stop
    /// and Send neither stops a turn meant to be queued nor queues a reply meant to stop it.
    static let gap: CGFloat = 44 - button
    /// The small reply box (ADR-0184): where the words start in its row, past the +, and the room they leave for the mic
    /// and for Send or Stop. It never shows Stop and Send side by side: both together mean something is written.
    static let smallWordsLeading: CGFloat = rowInset + button + gap + 2
    static let smallWordsTrailing: CGFloat = rowInset + button * 2 + gap * 2
    /// The seconds it takes to go small or come back, as the desktop's slim composer (ADR-0125).
    static let smallMotion = 0.2
}

/// The reply box's shape: its corners, with its top edge brought down by `top` while the box is small. Its top is the
/// only part that moves, and it animates.
struct ComposerShape: InsettableShape {
    var top: CGFloat = 0
    var inset: CGFloat = 0
    var animatableData: CGFloat {
        get { top }
        set { top = newValue }
    }
    func path(in rect: CGRect) -> Path {
        let box = CGRect(x: rect.minX, y: rect.minY + min(top, rect.height), width: rect.width, height: max(0, rect.height - top))
            .insetBy(dx: inset, dy: inset)
        return RoundedRectangle(cornerRadius: max(0, ComposerMetrics.radius - inset), style: .continuous).path(in: box)
    }
    func inset(by amount: CGFloat) -> ComposerShape {
        var shape = self
        shape.inset += amount
        return shape
    }
}

extension View {
    /// The reply box's floating ground; see `ComposerSurface`.
    func composerSurface<S: InsettableShape>(in shape: S) -> some View {
        modifier(ComposerSurface(shape: shape))
    }
    /// A round button's face in the reply box's row: `fill` in a circle the row's height, pressed across 44 points.
    func composerDisc<F: ShapeStyle>(_ fill: F) -> some View {
        frame(width: ComposerMetrics.button, height: ComposerMetrics.button)
            .background(fill, in: Circle())
            .rowPressArea()
    }
    /// A press area 44 points wide and tall for something drawn the reply box's row's height, reaching down from its top
    /// edge rather than up, so it never takes a press meant for the words above the row. It takes no more room than it
    /// is drawn.
    func rowPressArea() -> some View {
        let spare = 44 - ComposerMetrics.button
        return frame(minWidth: 44, minHeight: 44, alignment: .top)
            .contentShape(Rectangle())
            .padding(.horizontal, -spare / 2)
            .padding(.bottom, -spare)
    }
    /// The light round the reply box, whose corners are `radius`, at the top effort; see `EffortTraceLight`. Nothing is
    /// drawn while `lit` is false. `top` follows the small box's top edge down, with the lap unchanged: the light turns on
    /// a square stretched to whatever shape it is given, so it keeps its nine seconds round the small box too.
    func effortTrace(_ lit: Bool, radius: CGFloat, top: CGFloat = 0) -> some View {
        background { if lit { EffortTraceLight(radius: radius, halo: true).padding(.top, top) } }
            .overlay { if lit { EffortTraceLight(radius: radius, halo: false).padding(.top, top) } }
    }
    /// A press on the conversation puts the keyboard away when `empty` says the reply box holds nothing (ADR-0184). A press
    /// that means something else, on a link or a button, goes there instead, since a parent's tap yields to its children.
    /// Reads nothing until pressed, so it adds no work to the page.
    func tapPutsAwayKeyboard(when empty: @escaping () -> Bool) -> some View {
        contentShape(Rectangle()).onTapGesture {
            guard empty() else { return }
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
    }
    /// A round button drawn smaller than 44 points that still takes a press across 44, without taking more room.
    func pressArea(drawn size: CGFloat) -> some View {
        frame(width: 44, height: 44).contentShape(Circle()).padding(-(44 - size) / 2)
    }
}

/// The light that travels round the reply box while its thread, or Watcher, is at the top effort, as round the desktop's
/// composer (ADR-0019, amended October 26 and November 1; `effortTrace.css`): a thin bright head on the box's edge, and a
/// soft halo behind the box that spills onto the room, one lap every nine seconds. The iPhone has no colourway setting, so
/// it wears the desktop's default, Ember, from the theme's warning role. The halo is a glow, so it follows the Glow slider
/// and is not drawn at 0 (ADR-0051); the head is a line and stays. The lap runs in Core Animation (`TraceLoopView`), and
/// stops under Reduce Motion, in the `--ui-still` journeys and while the app is not in front, resting past the top-left
/// corner.
struct EffortTraceLight: View {
    let radius: CGFloat
    /// The halo, drawn behind the box so the box covers its inner half; otherwise the head on the edge.
    let halo: Bool
    @Environment(\.sottoTheme) private var theme
    @Environment(\.sottoGlow) private var glow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    var body: some View {
        if halo && !glow.shows {
            EmptyView()
        } else {
            let warning = theme.rgb(.warning)
            TraceLayers(radius: radius, halo: halo, color: warning, tip: halo ? warning : warning.mixed(with: theme.rgb(.ink), 0.4),
                        strength: halo ? CGFloat(glow.alpha(0.55)) : 1, reach: halo ? CGFloat(glow.radius(9)) : 0,
                        running: !reduceMotion && !DebugFlags.still && phase == .active)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// The trace's layers for SwiftUI.
private struct TraceLayers: UIViewRepresentable {
    let radius: CGFloat
    let halo: Bool
    let color: ThemeRGB
    let tip: ThemeRGB
    let strength: CGFloat
    let reach: CGFloat
    let running: Bool
    func makeUIView(context: Context) -> TraceLoopView { TraceLoopView(frame: .zero) }
    func updateUIView(_ view: TraceLoopView, context: Context) {
        view.paint(radius: radius, halo: halo, color: color, tip: tip, strength: strength, reach: reach)
        view.running = running
    }
}

/// One of the trace's two lights as layers: a conic gradient, a long faint tail and a bright head, on a square that turns
/// inside a layer that stretches it to the box's shape, so the light keeps an even pace along the long edges. The head is
/// masked to a 1.5 point band on the box's edge; the halo to the soft shadow of a thin ring round it, whose explicit path
/// Core Animation draws without an offscreen pass. Only the square's turn loops.
final class TraceLoopView: LoopingView {
    private let stretch = CALayer()
    private let light = CAGradientLayer()
    private let band = CAShapeLayer()
    /// Where the head rests, in radians: past the top-left corner, as on the desktop.
    private static let rest = -CGFloat.pi * 2 / 3
    private var painted: (CGFloat, Bool, ThemeRGB, ThemeRGB, CGFloat, CGFloat)?
    private var radius: CGFloat = 0
    private var halo = false
    private var reach: CGFloat = 0
    override init(frame: CGRect) {
        super.init(frame: frame)
        // The halo spills past the box on purpose.
        clipsToBounds = false
        stage.clipsToBounds = false
        light.type = .conic
        light.startPoint = CGPoint(x: 0.5, y: 0.5)
        light.endPoint = CGPoint(x: 1, y: 0.5)
        light.transform = CATransform3DMakeRotation(Self.rest, 0, 0, 1)
        stretch.addSublayer(light)
        stage.layer.addSublayer(stretch)
        stage.layer.mask = band
    }
    required init?(coder: NSCoder) { fatalError("TraceLoopView is made in code") }
    func paint(radius: CGFloat, halo: Bool, color: ThemeRGB, tip: ThemeRGB, strength: CGFloat, reach: CGFloat) {
        // A layer given its colours again, even the same ones, is drawn again; the view around it redraws far more often.
        if let painted, painted == (radius, halo, color, tip, strength, reach) { return }
        painted = (radius, halo, color, tip, strength, reach)
        self.radius = radius
        self.halo = halo
        self.reach = reach
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        light.colors = [color.uiColor(0), color.uiColor(0), color.uiColor(0.35), color.uiColor(1), tip.uiColor(1), color.uiColor(0)].map(\.cgColor)
        light.locations = [0, 0.7, 0.84, halo ? 0.93 : 0.95, 0.97, 1].map { NSNumber(value: $0) }
        stage.alpha = strength
        CATransaction.commit()
        setNeedsLayout()
    }
    override func layoutStage() {
        let side = max(bounds.height, 1)
        // The halo's square reaches far enough past the box for its soft edge; the head's only needs the box's corners.
        let cover = side * (halo ? 2.5 : 1.5)
        stretch.frame = bounds
        stretch.sublayerTransform = CATransform3DMakeScale(bounds.width / side, 1, 1)
        light.bounds = CGRect(x: 0, y: 0, width: cover, height: cover)
        light.position = CGPoint(x: bounds.midX, y: bounds.midY)
        band.frame = bounds
        let edge = UIBezierPath(roundedRect: bounds, cornerRadius: radius)
        if halo {
            band.path = nil
            band.fillColor = nil
            band.shadowColor = UIColor.black.cgColor
            band.shadowOpacity = 1
            band.shadowOffset = .zero
            band.shadowRadius = reach
            band.shadowPath = edge.cgPath.copy(strokingWithWidth: 2, lineCap: .butt, lineJoin: .round, miterLimit: 10)
        } else {
            edge.append(UIBezierPath(roundedRect: bounds.insetBy(dx: 1.5, dy: 1.5), cornerRadius: max(0, radius - 1.5)))
            band.path = edge.cgPath
            band.fillRule = .evenOdd
            band.fillColor = UIColor.black.cgColor
            band.shadowOpacity = 0
            band.shadowPath = nil
        }
    }
    override var loopLayer: CALayer { light }
    override func makeLoops() -> [String: CAAnimation] {
        let turn = CABasicAnimation(keyPath: "transform.rotation.z")
        turn.fromValue = NSNumber(value: Double(Self.rest))
        turn.toValue = NSNumber(value: Double(Self.rest + 2 * .pi))
        turn.duration = 9
        turn.repeatCount = .infinity
        turn.timingFunction = CAMediaTimingFunction(name: .linear)
        turn.isRemovedOnCompletion = false
        return ["turn": turn]
    }
}

// MARK: - Cards and glows

/// How a card is lit. Needs you carries a warm glow, and the Threads tab's working and answered cards an accent one; the
/// other tones paint the card the same (ADR-0051, amended October 30, 2026).
enum CardTone { case plain, needsYou, answered, working, online }

/// Whether a view sits on a sheet. A sheet's ground is the raised surface in dark, so a card on it steps up to the overlay
/// surface to stay a step off what is behind it.
private struct OnSheetKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    var sottoOnSheet: Bool {
        get { self[OnSheetKey.self] }
        set { self[OnSheetKey.self] = newValue }
    }
}

/// A card's surface, the desktop's card (ADR-0110): one fill a step off the room, with no outline, no highlight along its
/// top and no gradient. That fill is the theme's raised surface, a step darker than the room by day and lighter by night,
/// and the overlay surface on a sheet. A card that needs the user glows, and so do the Threads tab's working and answered
/// cards, which that tab keeps as they were while it becomes the Duo's sidebar list (ADR-0051, amended October 30, 2026).
/// Under Glass the card is the raised tint over the room.
struct CardSurface: ViewModifier {
    let tone: CardTone
    var radius: CGFloat = Radius.lg
    @Environment(\.sottoTheme) private var theme
    @Environment(\.sottoGlass) private var glass
    @Environment(\.sottoOnSheet) private var onSheet
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return content
            .background {
                if let glass { shape.fill(glass.raised.fill) } else { shape.fill(theme.color(fill)) }
            }
            .clipShape(shape)
            .background { glow }
    }
    @ViewBuilder private var glow: some View {
        switch tone {
        case .needsYou: GlowLayer(radius: radius, color: theme.rgb(.warning), alpha: 0.5, base: base, period: 6)
        case .working: GlowLayer(radius: radius, color: theme.rgb(.accent), alpha: 0.5, base: base, period: 4.4, working: true)
        case .answered: GlowLayer(radius: radius, color: theme.rgb(.accent), alpha: 0.6, base: base, period: nil)
        case .plain, .online: EmptyView()
        }
    }
    /// What the glow fills the card's shape with: the card's fill, or nothing under Glass, where the card is see-through.
    private var base: ThemeRGB? { glass == nil ? theme.rgb(fill) : nil }
    private var fill: ThemeRoleName { onSheet ? .overlay : .raised }
}

/// The switch the UI journeys use to measure what the looping animations cost: `--ui-still` stops every one of them.
/// Debug builds only. Flags are cached as O(1) booleans so hot update paths and view bodies never scan launch arguments.
enum DebugFlags {
    #if DEBUG
    static let fixtureResetHost = "ui-fixture-reset"
    /// Active UI journey arguments; defaults to process launch arguments and updates only via `setArguments(_:)`.
    private(set) static var arguments: [String] = ProcessInfo.processInfo.arguments
    private(set) static var still = ProcessInfo.processInfo.arguments.contains("--ui-still")
    /// The journeys that read the settings pill over and over keep the reply box full (`--ui-reply-box-stays-full`), so
    /// they stay about the pill. `testTheReplyBoxGoesSmall...` and its Watcher twin read the small box itself.
    private(set) static var replyBoxStaysFull = ProcessInfo.processInfo.arguments.contains("--ui-reply-box-stays-full")
    /// The simulator journeys that pass `--ui-end-probe` read where the conversation's end sits from `EndProbe`.
    private(set) static var probesEnd = ProcessInfo.processInfo.arguments.contains("--ui-end-probe")
    private(set) static var watchNoticeStays = ProcessInfo.processInfo.arguments.contains("--ui-watch-notice-stays")
    private(set) static var watcherPermissionUnconfirmed = ProcessInfo.processInfo.arguments.contains("--ui-watcher-permission-unconfirmed")
    private(set) static var publishesEverything = ProcessInfo.processInfo.arguments.contains("--ui-publish-everything")
    static func setArguments(_ newArguments: [String]) {
        arguments = newArguments
        still = newArguments.contains("--ui-still")
        replyBoxStaysFull = newArguments.contains("--ui-reply-box-stays-full")
        probesEnd = newArguments.contains("--ui-end-probe")
        watchNoticeStays = newArguments.contains("--ui-watch-notice-stays")
        watcherPermissionUnconfirmed = newArguments.contains("--ui-watcher-permission-unconfirmed")
        publishesEverything = newArguments.contains("--ui-publish-everything")
    }
    #else
    static let still = false
    static let replyBoxStaysFull = false
    #endif
}

/// A soft shadow drawn once: a blurred copy of the shape, flattened into an image and laid behind the view. SwiftUI's
/// `.shadow` redraws its blur whenever the view moves or anything in it changes, which in a scrolling page is every
/// frame, and it does so even for a clear colour; this costs a composite instead, and nothing at all when not showing.
struct SoftShadow<S: Shape>: View {
    let shape: S
    let color: Color
    let radius: CGFloat
    var y: CGFloat = 0
    var body: some View {
        let room = radius * 2 + abs(y)
        shape.fill(color)
            .padding(room)
            .blur(radius: radius)
            .offset(y: y)
            .drawingGroup()
            .padding(-room)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

extension SoftShadow: Equatable where S: Equatable {}

extension View {
    /// `.shadow` without its per-frame cost; see `SoftShadow`. `showing` false draws nothing.
    func softShadow<S: Shape & Equatable>(_ shape: S, color: Color, radius: CGFloat, y: CGFloat = 0, showing: Bool = true) -> some View {
        background {
            if showing { SoftShadow(shape: shape, color: color, radius: radius, y: y).equatable() }
        }
    }
    /// `.shadow` without its per-frame cost; see `SoftShadow`. `showing` false draws nothing.
    func softShadow<S: Shape>(_ shape: S, color: Color, radius: CGFloat, y: CGFloat = 0, showing: Bool = true) -> some View {
        background {
            if showing { SoftShadow(shape: shape, color: color, radius: radius, y: y) }
        }
    }
}

/// A coloured glow under a control: a `SoftShadow` whose reach and strength follow the glow, and nothing at all when
/// there is no glow. `alpha` is the glow's strength at the standard glow.
struct GlowShadow<S: Shape>: View {
    let shape: S
    let color: Color
    let alpha: Double
    let radius: CGFloat
    var y: CGFloat = 0
    @Environment(\.sottoGlow) private var glow
    var body: some View {
        if glow.shows {
            SoftShadow(shape: shape, color: color.opacity(glow.alpha(alpha)), radius: CGFloat(glow.radius(Double(radius))),
                       y: CGFloat(glow.radius(Double(y))))
        }
    }
}

extension View {
    /// A coloured glow under this view; see `GlowShadow`. `showing` false draws nothing.
    func glow<S: Shape>(_ shape: S, color: Color, alpha: Double, radius: CGFloat, y: CGFloat = 0, showing: Bool = true) -> some View {
        background {
            if showing { GlowShadow(shape: shape, color: color, alpha: alpha, radius: radius, y: y) }
        }
    }
}

/// The light behind a card, breathing slowly when it has a period. Still under Reduce Motion. Takes the card's corner
/// radius and resolved colours: the glow's colour opaque, with how strongly it shows as `alpha`.
private struct GlowLayer: View {
    let radius: CGFloat
    let color: ThemeRGB
    let alpha: CGFloat
    /// What the card's shape is filled with under the glow; nil leaves it clear.
    let base: ThemeRGB?
    let period: Double?
    /// A Working card's glow, which reaches less far than a Needs you card's on the Duo (`CardGlowReach`).
    var working = false
    @Environment(\.sottoGlow) private var glow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.duoLayout) private var duo
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        Group {
            if !glow.shows {
                EmptyView()
            } else if breathing {
                // Drawn by Core Animation, which fades it between 0.55 and full, half the period each way. It spills
                // past the card on purpose, so nothing here clips it.
                BreathingGlow(radius: radius, color: color, alpha: CGFloat(glow.alpha(Double(alpha))), base: base,
                              blur: blur, drop: drop, breath: (period ?? 4) / 2)
            } else {
                GlowImage(shape: RoundedRectangle(cornerRadius: radius, style: .continuous),
                          color: color.color.opacity(glow.alpha(Double(alpha))), base: base?.color ?? .clear, blur: blur, drop: drop)
                    .opacity(level)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
    private var breathing: Bool { period != nil && !reduceMotion && !DebugFlags.still }
    private var blur: CGFloat { CardGlowReach.blur(glow, duo: duo, scheme: scheme, working: working) }
    private var drop: CGFloat { CardGlowReach.drop(glow, duo: duo, scheme: scheme, working: working) }
    /// How bright the glow holds when it is not breathing.
    private var level: Double {
        if period == nil { return 1 }
        if reduceMotion { return 0.8 }
        return 0.55
    }
}

/// How far a card's glow reaches, so what stands near a card can keep clear of it.
enum CardGlowReach {
    /// The glow's blur and how far it falls below the card: 18 and 10 at the standard glow. `working` is a Working card's.
    static func blur(_ glow: PhoneGlow, duo: DuoLayout, scheme: ColorScheme, working: Bool = false) -> CGFloat {
        CGFloat(glow.radius(18)) * reach(duo: duo, scheme: scheme, working: working)
    }
    static func drop(_ glow: PhoneGlow, duo: DuoLayout, scheme: ColorScheme, working: Bool = false) -> CGFloat {
        CGFloat(glow.radius(10)) * reach(duo: duo, scheme: scheme, working: working)
    }
    /// How far below the card's bottom edge the glow shows: its drop, then its blur. Nothing at no glow.
    static func below(_ glow: PhoneGlow, duo: DuoLayout, scheme: ColorScheme, working: Bool = false) -> CGFloat {
        glow.shows ? drop(glow, duo: duo, scheme: scheme, working: working) + blur(glow, duo: duo, scheme: scheme, working: working) : 0
    }
    /// On the Duo in light, a glow reaches a sixth as far at the same strength, so it keeps its core and ends close to the
    /// card's edge rather than washing across the gutters onto the next card; dark keeps the full reach. Round 4 took it
    /// to a third (Zach's pick B, November 9, 2026) and round 6 tightened it again (his pick A, November 10, 2026).
    /// Folded and sideways, a Working card's teal reaches half as far again, in dark and light, at the same strength, so
    /// the Needs you cards' amber stands out and the teal halos no longer meet in the gutters (Zach's round 8 pick A,
    /// November 10, 2026). Status lights keep their own glow.
    private static func reach(duo: DuoLayout, scheme: ColorScheme, working: Bool) -> CGFloat {
        let base: CGFloat = duo != .none && scheme == .light ? 1.0 / 6 : 1
        return working && duo != .none && duo != .upright ? base / 2 : base
    }
}

/// The still glow: the card's shape with a soft shadow drawn once.
private struct GlowImage: View {
    let shape: RoundedRectangle
    let color: Color
    let base: Color
    let blur: CGFloat
    let drop: CGFloat
    var body: some View {
        shape.fill(base).softShadow(shape, color: color, radius: blur, y: drop)
    }
}

/// The breathing glow as layers.
private struct BreathingGlow: UIViewRepresentable {
    let radius: CGFloat
    let color: ThemeRGB
    let alpha: CGFloat
    let base: ThemeRGB?
    let blur: CGFloat
    let drop: CGFloat
    /// Seconds each way.
    let breath: Double
    func makeUIView(context: Context) -> GlowLoopView { GlowLoopView(frame: .zero) }
    func updateUIView(_ view: GlowLoopView, context: Context) {
        view.paint(radius: radius, glow: color, alpha: alpha, base: base, blur: blur, drop: drop)
        view.breath = breath
        view.running = true
    }
}

/// `GlowImage` as one layer: the card's shape filled with the surface, and the glow as its shadow. The shadow has an
/// explicit path, so Core Animation draws it without an offscreen pass. Its shadow radius is the still glow's blur, 18
/// at the standard glow: compared against CI captures, Core Animation's shadow radius and SwiftUI's blur radius spread the same distance.
/// The loop fades the whole of it between 0.55 and full, `breath` seconds each way.
final class GlowLoopView: LoopingView {
    private let card = CALayer()
    /// Seconds each way.
    var breath: Double = 2 {
        didSet { if breath != oldValue { refreshLoops(force: false) } }
    }
    override init(frame: CGRect) {
        super.init(frame: frame)
        // The glow spills past the card on purpose.
        clipsToBounds = false
        stage.clipsToBounds = false
        card.masksToBounds = false
        card.cornerCurve = .continuous
        stage.layer.addSublayer(card)
    }
    required init?(coder: NSCoder) { fatalError("GlowLoopView is made in code") }
    private var painted: (CGFloat, ThemeRGB, CGFloat, ThemeRGB?, CGFloat, CGFloat)?
    func paint(radius: CGFloat, glow: ThemeRGB, alpha: CGFloat, base: ThemeRGB?, blur: CGFloat, drop: CGFloat) {
        // A layer given its colours again, even the same ones, is drawn again; the view around it redraws far more often.
        if let painted, painted == (radius, glow, alpha, base, blur, drop) { return }
        painted = (radius, glow, alpha, base, blur, drop)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        // Clear, the shadow still follows its path.
        card.backgroundColor = base?.uiColor(1).cgColor ?? UIColor.clear.cgColor
        card.shadowColor = glow.uiColor(1).cgColor
        card.shadowOpacity = Float(alpha)
        card.shadowRadius = blur
        card.shadowOffset = CGSize(width: 0, height: drop)
        if card.cornerRadius != radius {
            card.cornerRadius = radius
            shapeShadow()
        }
        CATransaction.commit()
    }
    override func layoutStage() {
        card.frame = bounds
        shapeShadow()
    }
    private func shapeShadow() {
        card.shadowPath = UIBezierPath(roundedRect: card.bounds, cornerRadius: card.cornerRadius).cgPath
    }
    override var loopSignature: [CGFloat] { [CGFloat(breath)] }
    override func makeLoops() -> [String: CAAnimation] {
        ["breathe": Loops.basic("opacity", from: NSNumber(value: 0.55), to: NSNumber(value: 1.0), duration: breath, autoreverses: true)]
    }
}

/// A faint danger edge for something that failed or can't be reached: a short bar at the leading edge and a
/// tint that fades across.
struct FailedEdge: ViewModifier {
    @Environment(\.sottoTheme) private var theme
    var active = true
    var tint: Double = Tint.failed
    func body(content: Content) -> some View {
        content
            .background {
                if active {
                    LinearGradient(colors: [theme.color(.danger).opacity(tint), theme.color(.danger).opacity(0)], startPoint: .leading, endPoint: UnitPoint(x: 0.55, y: 0.5))
                }
            }
            .overlay(alignment: .leading) {
                if active {
                    UnevenRoundedRectangle(bottomTrailingRadius: 3, topTrailingRadius: 3)
                        .fill(theme.color(.danger))
                        .frame(width: 3)
                        .padding(.vertical, 10)
                        .glow(Rectangle(), color: theme.color(.danger), alpha: 1, radius: 7)
                        .opacity(0.8)
                        .accessibilityHidden(true)
                }
            }
    }
}

extension View {
    /// A card's surface and glow. Pad the content first.
    func sottoCard(_ tone: CardTone = .plain, radius: CGFloat = Radius.lg) -> some View {
        modifier(CardSurface(tone: tone, radius: radius))
    }
    func failedEdge(_ active: Bool = true, tint: Double = Tint.failed) -> some View { modifier(FailedEdge(active: active, tint: tint)) }
}

/// The light that runs along the bottom of a working card. Absent under Reduce Motion. While it is not running it
/// draws nothing, as the old resting streak sat out of sight past the leading edge.
struct Runner: View, Equatable {
    @Environment(\.sottoTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    static func == (a: Self, b: Self) -> Bool { true }
    var body: some View {
        Group {
            if running {
                RunnerStreak(color: theme.rgb(.accent))
            } else {
                Color.clear
            }
        }
        .frame(height: 2)
        .clipped()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
    private var running: Bool { !reduceMotion && !DebugFlags.still }
}

/// The runner's streak, moved by Core Animation.
private struct RunnerStreak: UIViewRepresentable {
    let color: ThemeRGB
    func makeUIView(context: Context) -> RunnerLoopView { RunnerLoopView(frame: .zero) }
    func updateUIView(_ view: RunnerLoopView, context: Context) {
        view.paint(color)
        view.running = true
    }
}

/// A streak 40% of the width wide, clear to 0.9 of the accent to clear, that crosses from just past the leading edge
/// to just past the trailing edge in 2.8 seconds and starts again.
final class RunnerLoopView: LoopingView {
    private let streak = CAGradientLayer()
    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        streak.startPoint = CGPoint(x: 0, y: 0.5)
        streak.endPoint = CGPoint(x: 1, y: 0.5)
        stage.layer.addSublayer(streak)
    }
    required init?(coder: NSCoder) { fatalError("RunnerLoopView is made in code") }
    private var painted: ThemeRGB?
    func paint(_ color: ThemeRGB) {
        // A layer given its colours again, even the same ones, is drawn again; the view around it redraws far more often.
        guard color != painted else { return }
        painted = color
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        streak.colors = [color.uiColor(0).cgColor, color.uiColor(0.9).cgColor, color.uiColor(0).cgColor]
        CATransaction.commit()
    }
    override func layoutStage() {
        // At rest the streak sits just past the leading edge; the loop slides the whole stage across.
        let width = bounds.width * 0.4
        streak.frame = CGRect(x: -width, y: 0, width: width, height: bounds.height)
    }
    override var loopSignature: [CGFloat] { [bounds.width] }
    override func makeLoops() -> [String: CAAnimation] {
        ["run": Loops.basic("transform.translation.x", from: NSNumber(value: 0.0), to: NSNumber(value: Double(bounds.width * 1.4)),
                            duration: 2.8, autoreverses: false)]
    }
}

// MARK: - Loops run by Core Animation

/// A looping animation SwiftUI would drive by evaluating views every frame in the app. Core Animation runs these in
/// the render server instead, so a page that only breathes and drifts leaves the app idle.
enum Loops {
    /// Eases in and out like SwiftUI's `.easeInOut`, repeats forever, and stays on the layer when it would finish.
    static func basic(_ keyPath: String, from: Any, to: Any, duration: CFTimeInterval, autoreverses: Bool) -> CABasicAnimation {
        let animation = CABasicAnimation(keyPath: keyPath)
        animation.fromValue = from
        animation.toValue = to
        animation.duration = duration
        animation.autoreverses = autoreverses
        animation.repeatCount = .infinity
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        animation.isRemovedOnCompletion = false
        return animation
    }
}

/// A view whose loops Core Animation runs. Subclasses draw on `stage`, which fills the view, and say which animations
/// loop on the stage's layer, or on another layer drawn on the stage that `loopLayer` names. They are added while the
/// view is `running` and in a window, added afresh each time it enters a window, added again if missing when the app
/// returns to the foreground, and rebuilt only when `loopSignature` changes, so new colours or a new height never
/// restart a breath. It takes no touches and VoiceOver does not see it.
class LoopingView: UIView {
    /// What subclasses draw on and the loops move. SwiftUI owns this view's own frame and transform; the stage is ours.
    let stage = UIView()
    /// Whether the loops should run.
    var running = false {
        didSet { if running != oldValue { refreshLoops(force: false) } }
    }
    private var builtKeys: [String] = []
    private var builtSignature: [CGFloat]? = nil

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
        stage.backgroundColor = .clear
        stage.isUserInteractionEnabled = false
        addSubview(stage)
        NotificationCenter.default.addObserver(self, selector: #selector(returnedToForeground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError("LoopingView is made in code") }

    /// Lays out what is drawn on the stage for the current bounds. Runs with implicit layer animations off.
    func layoutStage() {}
    /// The loops by key, for the current bounds.
    func makeLoops() -> [String: CAAnimation] { [:] }
    /// What the loops are built from beyond their keys, such as a width they travel; a change rebuilds them.
    var loopSignature: [CGFloat] { [] }
    /// The layer the loops run on: the stage's own, unless a subclass moves something drawn on the stage, such as a mask.
    var loopLayer: CALayer { stage.layer }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        stage.frame = bounds
        layoutStage()
        CATransaction.commit()
        refreshLoops(force: false)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        refreshLoops(force: true)
    }

    @objc private func returnedToForeground() {
        refreshLoops(force: false)
    }

    /// Adds the loops when they should run and are missing or out of date, and takes them off when they should not.
    func refreshLoops(force: Bool) {
        guard running, window != nil, bounds.width > 0, bounds.height > 0 else {
            stopLoops()
            return
        }
        let signature = loopSignature
        let layer = loopLayer
        let missing = builtKeys.isEmpty || builtKeys.contains { layer.animation(forKey: $0) == nil }
        if !force && !missing && builtSignature == signature { return }
        stopLoops()
        let loops = makeLoops()
        for (key, animation) in loops {
            layer.add(animation, forKey: key)
        }
        builtKeys = Array(loops.keys)
        builtSignature = signature
    }

    private func stopLoops() {
        let layer = loopLayer
        for key in builtKeys {
            layer.removeAnimation(forKey: key)
        }
        builtKeys = []
        builtSignature = nil
    }
}

// MARK: - Headings

/// A section's heading: an optional light, the name and how many it holds.
struct SectionHeading: View, Equatable {
    let title: String
    var count: Int? = nil
    var light: Light.Tone? = nil
    init(_ title: String, count: Int? = nil, light: Light.Tone? = nil) {
        self.title = title
        self.count = count
        self.light = light
    }
    var body: some View {
        HStack(spacing: Space.s2) {
            if let light { Light(tone: light) }
            Text(title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink)
            if let count { Text("\(count)").font(.sotto(.small)).foregroundStyle(Palette.muted) }
        }
        .padding(.top, Space.s7)
        .padding(.bottom, Space.s3)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A group's quiet heading, as on Settings.
struct SectionLabel: View, Equatable {
    let text: String
    /// The room above it, which a page's first label can take in.
    var top: CGFloat = Space.s7
    init(_ text: String, top: CGFloat = Space.s7) { self.text = text; self.top = top }
    var body: some View {
        Text(text).font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
            .padding(.horizontal, Space.s1).padding(.top, top).padding(.bottom, Space.s2)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Buttons

/// Press feedback: a slight shrink, or a dim under Reduce Motion.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PressBody(configuration: configuration)
    }
}

private struct PressBody: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.972 : 1)
            .opacity(configuration.isPressed && reduceMotion ? 0.7 : 1)
            .animation(.easeOut(duration: 0.16), value: configuration.isPressed)
    }
}

/// The capsule buttons. Primary is the one accent action on a surface; soft and ghost are the others; danger
/// removes or stops something. Outline is soft's action as a ring on the surface's own fill, where a soft fill would
/// read as a primary that can't be pressed yet.
enum PillKind { case primary, soft, ghost, danger, outline }

struct PillButtonStyle: ButtonStyle {
    var kind: PillKind = .soft
    var wide = false
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        PillBody(label: configuration.label, pressed: configuration.isPressed, kind: kind, wide: wide, compact: compact)
    }
}

private struct PillBody: View {
    let label: ButtonStyleConfiguration.Label
    let pressed: Bool
    let kind: PillKind
    let wide: Bool
    let compact: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sottoTheme) private var theme
    @Environment(\.duoLayout) private var duo
    /// On the Duo, a primary button that can't be pressed yet, such as Send answer before a choice, is the soft grey of
    /// Not now with muted words, and turns the accent once it can be pressed. In light, pale teal behind a white label at
    /// 42% could hardly be read (Zach's pick, November 9, 2026, round 4); in dark, the dimmed teal was still the most
    /// coloured thing in view and looked pressable (Zach's round 7 pick A, November 10, 2026).
    private var greyedPrimary: Bool { kind == .primary && !enabled && duo != .none }
    private var drawn: PillKind { greyedPrimary ? .soft : kind }
    var body: some View {
        label
            .font(.sotto(compact ? .small : .body, .semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, compact ? Space.s3 : Space.s4)
            .padding(.vertical, Space.s2)
            .frame(maxWidth: wide ? .infinity : nil, minHeight: compact ? 40 : 44)
            .foregroundStyle(greyedPrimary ? Palette.muted : foreground)
            .modifier(PillGround(fill: fill, glass: drawn == .soft))
            .overlay { if drawn == .outline { Capsule().strokeBorder(Palette.ink.opacity(0.3), lineWidth: 1.5) } }
            .glow(Capsule(), color: theme.color(.accent), alpha: 0.4, radius: 10, y: 6, showing: kind == .primary && enabled)
            .contentShape(Capsule())
            .opacity(enabled || greyedPrimary ? 1 : 0.42)
            .scaleEffect(pressed && !reduceMotion ? 0.972 : 1)
            .opacity(pressed && reduceMotion ? 0.7 : 1)
            .animation(.easeOut(duration: 0.16), value: pressed)
    }
    private var foreground: ThemeRole {
        switch drawn {
        case .primary: return Palette.onAccent
        case .soft, .outline: return Palette.ink
        case .ghost: return Palette.accentText
        case .danger: return Palette.dangerText
        }
    }
    private var fill: ThemeRole {
        switch drawn {
        case .primary: return Palette.accent
        case .soft: return Palette.fillSoft
        case .ghost, .outline: return ThemeRole.clear
        case .danger: return Palette.danger.opacity(Tint.dangerButton)
        }
    }
}

/// The one accent action on a surface.
struct ActionStyle: ButtonStyle {
    var wide = false
    func makeBody(configuration: Configuration) -> some View {
        PillBody(label: configuration.label, pressed: configuration.isPressed, kind: .primary, wide: wide, compact: false)
    }
}

/// Every other action: the same shape on a soft fill.
struct PlainStyle: ButtonStyle {
    var wide = false, compact = false
    func makeBody(configuration: Configuration) -> some View {
        PillBody(label: configuration.label, pressed: configuration.isPressed, kind: .soft, wide: wide, compact: compact)
    }
}

/// A choice in a question: left-aligned, with its explanation under it, ringed in the accent once chosen.
struct ChoiceStyle: ButtonStyle {
    var chosen = false
    func makeBody(configuration: Configuration) -> some View {
        ChoiceBody(label: configuration.label, pressed: configuration.isPressed, chosen: chosen)
    }
}

private struct ChoiceBody: View {
    let label: ButtonStyleConfiguration.Label
    let pressed: Bool
    let chosen: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sottoTheme) private var theme
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.md, style: .continuous)
        return label
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, Space.s4).padding(.vertical, Space.s3)
            .foregroundStyle(Palette.ink)
            .background(shape.fill(chosen ? theme.color(.accent).opacity(0.12) : theme.color(.fillSofter)))
            .overlay(shape.strokeBorder(chosen ? theme.color(.accent).opacity(0.8) : theme.color(.hairline), lineWidth: chosen ? 1.5 : 1))
            .glow(shape, color: theme.color(.accent), alpha: 0.35, radius: 10, showing: chosen)
            .contentShape(shape)
            .opacity(!enabled ? 0.5 : 1)
            .scaleEffect(pressed && !reduceMotion ? 0.985 : 1)
            .opacity(pressed && reduceMotion ? 0.7 : 1)
            .animation(.easeOut(duration: 0.16), value: pressed)
    }
}

/// A chip: a short choice in a capsule, glowing in the accent once chosen.
struct ChipStyle: ButtonStyle {
    var selected = false
    /// A narrower chip, so a row of them fits the Duo's cover screen.
    var tight = false
    func makeBody(configuration: Configuration) -> some View {
        ChipBody(label: configuration.label, pressed: configuration.isPressed, selected: selected, tight: tight)
    }
}

private struct ChipBody: View {
    let label: ButtonStyleConfiguration.Label
    let pressed: Bool
    let selected: Bool
    let tight: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sottoTheme) private var theme
    var body: some View {
        label
            .font(.sotto(.small, .semibold))
            .lineLimit(2)
            .padding(.horizontal, tight ? Space.s3 : Space.s4)
            .padding(.vertical, Space.s2)
            .frame(minHeight: 44)
            .foregroundStyle(Palette.ink)
            .modifier(PillGround(fill: selected ? ThemeRole.clear : Palette.fillSoft, glass: !selected))
            .background { if selected { Capsule().fill(theme.tinted(.surface, with: .accent, Tint.chosen)) } }
            .overlay(Capsule().strokeBorder(selected ? theme.color(.accent) : theme.color(.hairline), lineWidth: selected ? 1.5 : 1))
            .glow(Capsule(), color: theme.color(.accent), alpha: 0.45, radius: 9, showing: selected)
            .contentShape(Capsule())
            .opacity(enabled ? 1 : 0.5)
            .scaleEffect(pressed && !reduceMotion ? 0.972 : 1)
            .opacity(pressed && reduceMotion ? 0.7 : 1)
            .animation(.easeOut(duration: 0.16), value: pressed)
            .animation(.easeInOut(duration: 0.25), value: selected)
    }
}

/// The round glass button at the trailing edge of a page's heading, such as New thread.
struct GlassCircleStyle: ButtonStyle {
    /// On the iPhone Duo only New thread glows at rest; the other round buttons stand flat, so the strongest light on an
    /// idle screen is what needs the user (Zach's pick C, November 8, 2026; ADR-0051, amended).
    var flatOnDuo = false
    func makeBody(configuration: Configuration) -> some View {
        GlassCircleBody(label: configuration.label, pressed: configuration.isPressed, flatOnDuo: flatOnDuo)
    }
}

private struct GlassCircleBody: View {
    let label: ButtonStyleConfiguration.Label
    let pressed: Bool
    let flatOnDuo: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.sottoTheme) private var theme
    @Environment(\.duoLayout) private var duo
    var body: some View {
        label
            .font(.system(size: 20, weight: .semibold))
            .foregroundStyle(Palette.accentText)
            .frame(width: 44, height: 44)
            .modifier(CircleGround(ring: theme.color(.accent).opacity(0.28), tint: theme.color(.accent)))
            .glow(Circle(), color: theme.color(.accent), alpha: 0.6, radius: 12, y: 6, showing: !(flatOnDuo && duo != .none))
            .contentShape(Circle())
            .opacity(enabled ? 1 : 0.42)
            .scaleEffect(pressed && !reduceMotion ? 0.94 : 1)
            .opacity(pressed && reduceMotion ? 0.7 : 1)
            .animation(.easeOut(duration: 0.16), value: pressed)
    }
}

/// A pill's fill. Under Glass on iOS 26 and later a soft pill or chip is Liquid Glass that answers the touch instead.
private struct PillGround: ViewModifier {
    let fill: ThemeRole
    let glass: Bool
    @Environment(\.sottoGlass) private var tints
    @ViewBuilder func body(content: Content) -> some View {
        if glass, tints != nil, #available(iOS 26, *) {
            content.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            content.background(fill, in: Capsule())
        }
    }
}

/// The round button's glass, ringed in the accent; under Glass on iOS 26 and later, Liquid Glass lightly tinted with it.
private struct CircleGround: ViewModifier {
    let ring: Color
    let tint: Color
    @Environment(\.sottoGlass) private var tints
    @ViewBuilder func body(content: Content) -> some View {
        if tints != nil, #available(iOS 26, *) {
            content.glassEffect(.regular.tint(tint.opacity(0.18)).interactive(), in: Circle())
        } else {
            content.glass(in: Circle()).overlay(Circle().strokeBorder(ring, lineWidth: 1))
        }
    }
}

// MARK: - Layout

/// Lays its children out in rows, wrapping to the next row when one is full. For chips.
struct FlowLayout: Layout {
    var spacing: CGFloat = Space.s2
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
            if x > 0 && x + size.width > width {
                y += rowHeight + spacing
                x = 0
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: proposal.width ?? widest, height: y + rowHeight)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
            if x > bounds.minX && x + size.width > bounds.maxX {
                y += rowHeight + spacing
                x = bounds.minX
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), anchor: .topLeading, proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

// MARK: - Toast

/// A short confirmation that drops in under the status bar and leaves on its own after a moment.
struct Toast: View {
    let text: String
    var body: some View {
        HStack(spacing: Space.s2) {
            Image(systemName: "checkmark").font(.system(size: 12, weight: .bold))
                .foregroundStyle(Palette.onAccent)
                .frame(width: 24, height: 24)
                .background(Palette.accent, in: Circle())
                .accessibilityHidden(true)
            Text(text).font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink).lineLimit(2)
        }
        .padding(.leading, Space.s3).padding(.trailing, 18).padding(.vertical, 10)
        .glass(in: Capsule(), strong: true)
        .softShadow(Capsule(), color: Color.black.opacity(0.3), radius: 20, y: 12)
        .padding(.horizontal, Space.s4)
        .accessibilityElement(children: .combine)
    }
}

private struct ToastPresenter: ViewModifier {
    @Binding var message: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if let shown = message {
                    Toast(text: shown)
                        .swipeAway { message = nil }
                        .padding(.top, Space.s1)
                        .transition(reduceMotion ? AnyTransition.opacity : AnyTransition.move(edge: .top).combined(with: .opacity))
                        .task(id: shown) {
                            UIAccessibility.post(notification: .announcement, argument: shown)
                            try? await Task.sleep(nanoseconds: 2_600_000_000)
                            if message == shown { message = nil }
                        }
                }
            }
            .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.5, dampingFraction: 0.82), value: message)
    }
}

extension View {
    /// Shows `message` as a toast until it leaves on its own, then sets it back to nil.
    func toast(_ message: Binding<String?>) -> some View { modifier(ToastPresenter(message: message)) }
    /// Lets a banner or toast be swiped away sideways, and VoiceOver's escape gesture close it.
    func swipeAway(_ dismiss: @escaping () -> Void) -> some View { modifier(SwipeAway(dismiss: dismiss)) }
}

/// Follows a sideways drag and lets go past a third of the way, or on a flick; a shorter drag springs back. A vertical
/// drag is left to the page, so a banner inside a list never stops it scrolling.
private struct SwipeAway: ViewModifier {
    let dismiss: () -> Void
    @State private var offset: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func body(content: Content) -> some View {
        content
            .offset(x: offset)
            .opacity(1 - min(0.7, abs(offset) / 240))
            .simultaneousGesture(DragGesture(minimumDistance: 16)
                .onChanged { drag in
                    guard offset != 0 || abs(drag.translation.width) > abs(drag.translation.height) else { return }
                    offset = drag.translation.width
                }
                .onEnded { drag in
                    guard offset != 0 else { return }
                    let flung = drag.predictedEndTranslation.width
                    if abs(offset) > 120 || abs(flung) > 240 {
                        withAnimation(.easeOut(duration: reduceMotion ? 0.01 : 0.18)) { offset = flung < 0 ? -480 : 480; dismiss() }
                    } else {
                        withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) { offset = 0 }
                    }
                })
            .accessibilityAction(.escape) { dismiss() }
    }
}

// MARK: - Fields, boxes and banners

extension View {
    /// A tab's pushed page: the canvas behind it and a title.
    func page(_ title: String) -> some View {
        pageGround().navigationTitle(title)
            .toolbarBackground(Palette.canvas, for: .navigationBar)
    }
    /// A text field's box.
    func fieldSurface() -> some View {
        padding(Space.s3).frame(minHeight: 48)
            .background(Palette.fillSofter, in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).strokeBorder(Palette.hairline, lineWidth: 1))
    }
    /// A padded card on the surface.
    func card() -> some View {
        padding(Space.s4).frame(maxWidth: .infinity, alignment: .leading).sottoCard(.plain)
    }
}
