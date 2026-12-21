import XCTest

private let title = "避難場所検索"
private let facility = "室蘭市防災センター"

final class PWAAcceptance: XCTestCase {
    private let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private let clip = XCUIApplication(bundleIdentifier: "com.apple.webapp")

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    private func element(_ app: XCUIApplication, labelled label: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func text(_ value: String, in app: XCUIApplication) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
    }

    private func press(_ el: XCUIElement, timeout: TimeInterval = 12) {
        XCTAssertTrue(el.waitForExistence(timeout: timeout), "Missing control: \(el)")
        el.tap()
    }

    private func safariButton(_ names: [String]) -> XCUIElement {
        safari.buttons.matching(NSPredicate(format: "identifier IN %@ OR label IN %@", names, names)).firstMatch
    }

    private func homeIcon() -> XCUIElement {
        springboard.icons[title].firstMatch
    }

    private func openClip() {
        XCUIDevice.shared.press(.home)
        let icon = homeIcon()
        for _ in 0..<4 {
            if icon.exists && icon.isHittable { break }
            // The new clip may occupy a second Home Screen page.
            springboard.swipeLeft()
        }
        press(icon)
        XCTAssertTrue(clip.webViews.firstMatch.waitForExistence(timeout: 25),
                      "Home Screen launch must be a Web Clip, not Safari")
        XCTAssertTrue(text("避難場所検索（オフライン対応）", in: clip).waitForExistence(timeout: 25),
                      "The shelters PWA did not render in the Web Clip")
    }

    private func coldLaunch() {
        if clip.state != .notRunning { clip.terminate() }
        XCTAssertEqual(clip.state, .notRunning, "Must leave the previous Web Clip process")
        openClip()
    }

    private func select(_ name: String) {
        press(element(clip, labelled: "都道府県（検索するデータ）"))
        press(element(clip, labelled: name))
        let done = clip.buttons.matching(NSPredicate(format: "label IN %@", ["完了", "Done"])).firstMatch
        if done.exists && done.isHittable { done.tap() }
    }

    private func browse() {
        let field = clip.textFields["市区町村名または施設名"].firstMatch
        press(field)
        if field.value as? String != facility { field.typeText(facility) }
        XCTAssertEqual(field.value as? String, facility, "The search must use the named fixture")
        press(clip.buttons["市区町村・施設名で一覧を見る"])
    }

    func testInstallAndSave() {
        safari.activate()
        XCTAssertTrue(text("避難場所検索（オフライン対応）", in: safari).waitForExistence(timeout: 45))
        let share = safariButton(["ShareButton", "Share", "共有"])
        if !share.exists || !share.isHittable {
            // Dismiss a fresh Safari's compact-toolbar education popover
            // by tapping the known page heading outside it, not its coordinates.
            text("避難場所検索（オフライン対応）", in: safari).tap()
        }
        if !share.exists || !share.isHittable {
            let menuNames = ["MoreButton", "MoreMenuButton", "TabBarMenuButton", "More", "More Menu",
                             "More Actions", "Page Menu", "Tab Bar Menu", "その他", "その他のアクション",
                             "その他の操作", "その他のメニュー", "ページメニュー", "…", "•••"]
            let menu = safari.descendants(matching: .any).matching(
                NSPredicate(format: "identifier IN %@ OR label IN %@", menuNames, menuNames)).firstMatch
            if !menu.exists || !menu.isHittable {
                let names = safari.buttons.allElementsBoundByIndex
                    .map { "\($0.identifier):\($0.label)" }
                    .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                XCTFail("Missing Safari Share or More accessibility control; button identifiers/labels: \(names)")
                return
            }
            press(menu)
        }
        press(share)

        var add = element(safari, labelled: "Add to Home Screen")
        if !add.exists { add = element(safari, labelled: "ホーム画面に追加") }
        for _ in 0..<3 {
            if add.exists && add.isHittable { break }
            // Expands the Share sheet / scrolls its actions, without coordinates.
            safari.swipeUp()
            let english = element(safari, labelled: "Add to Home Screen")
            if english.exists { add = english }
        }
        press(add)
        press(safariButton(["Add", "追加"]))
        openClip()

        select("北海道")
        press(clip.buttons["この都道府県のデータを読み込む（端末に保存）"])
        XCTAssertTrue(text("端末に保存しました。", in: clip).waitForExistence(timeout: 45))
        XCTAssertTrue(text("北海道は保存済みです", in: clip).waitForExistence(timeout: 35))
    }

    func testUpgradeKeepsSavedPrefecture() {
        coldLaunch()
        XCTAssertTrue(text("県データ：保存済み 1件", in: clip).waitForExistence(timeout: 40))
        select("北海道")
        XCTAssertTrue(text("北海道は保存済みです", in: clip).waitForExistence(timeout: 35))
    }

    func testOfflineColdLaunchAndSearch() {
        coldLaunch()
        select("北海道")
        XCTAssertTrue(text("北海道は保存済みです", in: clip).waitForExistence(timeout: 35))
        browse()
        XCTAssertTrue(text("距離不明の一覧（最寄り検索ではありません）", in: clip).waitForExistence(timeout: 35))
        XCTAssertTrue(text(facility, in: clip).waitForExistence(timeout: 15))
        XCTAssertTrue(text("津波災害は３階以上", in: clip).waitForExistence(timeout: 15))

        select("青森県")
        XCTAssertTrue(text("青森県は未保存です", in: clip).waitForExistence(timeout: 35))
        browse()
        XCTAssertTrue(text("閲覧できませんでした:", in: clip).waitForExistence(timeout: 35))
        XCTAssertFalse(text("距離不明の一覧（最寄り検索ではありません）", in: clip).exists)
    }

    func testReconnectAndRefresh() {
        coldLaunch()
        select("北海道")
        press(clip.buttons["最新データに強制更新する（オンライン時）"])
        XCTAssertTrue(text("北海道の最新データに更新し、端末の保存も置き換えました", in: clip)
            .waitForExistence(timeout: 45))
        XCTAssertTrue(text("北海道は保存済みです", in: clip).waitForExistence(timeout: 35))
    }
}
