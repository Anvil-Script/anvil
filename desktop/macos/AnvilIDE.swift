// Anvil IDE for macOS: a window with the Anvil editor in it.
//
// The app bundle carries Node.js (Contents/Resources/node) and Anvil
// (Contents/Resources/anvil). On launch it starts `anvil edit` with the
// bundled Node.js, reads the address it prints and shows that page in a
// WKWebView. Quitting stops the server. C programs are compiled with Apple's
// Command Line Tools (/usr/bin/clang).

import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  private var window: NSWindow!
  private var webView: WKWebView!
  private var server: Process?
  private var serverURL: URL?
  private var pendingFile: String?
  private var output = ""
  private var mayClose = false

  // MARK: - start and stop

  func application(_ sender: NSApplication, openFile filename: String) -> Bool {
    if serverURL != nil {
      openInEditor(filename)
    } else {
      pendingFile = filename // opened before the server started; it is passed to `anvil edit`
    }
    return true
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    let config = WKWebViewConfiguration()
    config.userContentController.add(self, name: "anvil")
    webView = WKWebView(frame: .zero, configuration: config)
    webView.uiDelegate = self
    webView.navigationDelegate = self
    webView.setValue(false, forKey: "drawsBackground")

    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable],
                      backing: .buffered, defer: false)
    window.title = "Anvil IDE"
    window.backgroundColor = NSColor(calibratedRed: 0.086, green: 0.094, blue: 0.110, alpha: 1)
    window.contentView = webView
    window.delegate = self
    window.collectionBehavior = [.fullScreenPrimary]
    window.center()
    window.setFrameAutosaveName("AnvilIDE")
    window.makeKeyAndOrderFront(nil)
    showMessage("Starting Anvil IDE…")
    startServer()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if mayClose || serverURL == nil { return .terminateNow }
    confirmDiscard { discard in
      if discard { self.mayClose = true }
      sender.reply(toApplicationShouldTerminate: discard)
    }
    return .terminateLater
  }

  func applicationWillTerminate(_ notification: Notification) {
    server?.terminate()
  }

  private func startServer() {
    guard let resources = Bundle.main.resourceURL else { return }
    let process = Process()
    process.executableURL = resources.appendingPathComponent("node/bin/node")
    var arguments = [resources.appendingPathComponent("anvil/bin/anvil").path, "edit"]
    if let file = pendingFile { arguments.append(file) }
    process.arguments = arguments
    var environment = ProcessInfo.processInfo.environment
    environment["ANVIL_NO_OPEN"] = "1"
    // apps started from Finder get a short PATH; add the usual places for pkg-config and C libraries
    environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
    process.environment = environment
    process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        return
      }
      let text = String(decoding: data, as: UTF8.self)
      DispatchQueue.main.async { self?.received(text) }
    }
    process.terminationHandler = { [weak self] _ in
      DispatchQueue.main.async {
        guard let self = self, self.serverURL == nil, !self.mayClose else { return }
        self.showMessage("The Anvil server stopped before Anvil IDE could open.\n\n" + self.output)
      }
    }
    do {
      try process.run()
      server = process
    } catch {
      showMessage("Anvil IDE could not start Node.js: \(error.localizedDescription)")
    }
  }

  private func received(_ text: String) {
    output += text
    if output.count > 20000 { output = String(output.suffix(20000)) }
    guard serverURL == nil,
          let range = output.range(of: #"http://127\.0\.0\.1:[0-9]+/"#, options: .regularExpression),
          let url = URL(string: String(output[range])) else { return }
    serverURL = url
    webView.load(URLRequest(url: url))
  }

  private func showMessage(_ text: String) {
    let escaped = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    let html = """
      <html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#16181c;color:#b9bec6;
      font:14px -apple-system,sans-serif"><pre style="white-space:pre-wrap;max-width:80ch;font:inherit">\(escaped)</pre></body></html>
      """
    webView.loadHTMLString(html, baseURL: nil)
  }

  private func openInEditor(_ path: String) {
    guard let data = try? JSONSerialization.data(withJSONObject: [path]),
          let json = String(data: data, encoding: .utf8) else { return }
    webView.evaluateJavaScript("window.anvilOpenPath && window.anvilOpenPath(\(json)[0])")
    window.makeKeyAndOrderFront(nil)
  }

  // MARK: - closing with unsaved work

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if mayClose || serverURL == nil { return true }
    confirmDiscard { discard in
      if discard {
        self.mayClose = true
        sender.close()
      }
    }
    return false
  }

  private func confirmDiscard(_ done: @escaping (Bool) -> Void) {
    webView.evaluateJavaScript("window.anvilUnsaved ? window.anvilUnsaved() : false") { result, _ in
      guard (result as? Bool) == true else { return done(true) }
      let alert = NSAlert()
      alert.messageText = "Close without saving?"
      alert.informativeText = "The open file has changes that are not saved."
      alert.addButton(withTitle: "Cancel")
      alert.addButton(withTitle: "Close Without Saving")
      alert.beginSheetModal(for: self.window) { response in done(response == .alertSecondButtonReturn) }
    }
  }

  // MARK: - the page

  // the Layout menu's Full screen item: window.webkit.messageHandlers.anvil.postMessage('fullscreen')
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    if message.body as? String == "fullscreen" { window.toggleFullScreen(nil) }
  }

  // links outside the editor open in the default browser
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = action.request.url, let base = serverURL, url.host != base.host || url.port != base.port,
       url.scheme == "http" || url.scheme == "https" {
      NSWorkspace.shared.open(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.beginSheetModal(for: window) { _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
  }

  // MARK: - menus

  private func buildMenu() {
    let main = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) {
      let item = NSMenuItem()
      let menu = NSMenu(title: title)
      items.forEach { menu.addItem($0) }
      item.submenu = menu
      main.addItem(item)
    }
    func item(_ title: String, _ action: Selector?, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
      i.keyEquivalentModifierMask = modifiers
      return i
    }
    add("Anvil IDE", [
      item("About Anvil IDE", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
      .separator(),
      item("Hide Anvil IDE", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
      item("Show All", #selector(NSApplication.unhideAllApplications(_:)), ""),
      .separator(),
      item("Quit Anvil IDE", #selector(NSApplication.terminate(_:)), "q"),
    ])
    // the page handles undo and redo itself; these items make the shortcuts reach text fields too
    add("Edit", [
      item("Undo", Selector(("undo:")), "z"),
      item("Redo", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"),
      item("Copy", #selector(NSText.copy(_:)), "c"),
      item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    add("View", [item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
    add("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Zoom", #selector(NSWindow.performZoom(_:)), ""),
    ])
    NSApp.mainMenu = main
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
