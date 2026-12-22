// Licensed under the Apache License, Version 2.0.
// Native zero-dependency WebKit HTML renderer & live interactive viewer for herdr-preview.
// Includes an ephemeral 127.0.0.1 HTTP server (with optional on-demand remote asset proxy via `hc`)
// so ES modules, fetch(), Canvas/rAF, WebGL, WASM, and relative paths work identically to a browser.

import Cocoa
import CoreGraphics
import Darwin
import WebKit

private func fail(_ message: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    _exit(code)
}

private struct CommonOpts {
    let htmlPath: String
    let directUrl: String?
    let videoPath: String?
    let baseDir: String?
    let remoteMachine: String?
    let remoteRoot: String?
    let hcBin: String?
}

private struct DockSpec {
    var width: CGFloat
    var height: CGFloat
    var rightInset: CGFloat
    var bottomInset: CGFloat
    var visible: Bool
    var cornerRadius: CGFloat
}

private enum Mode {
    case snapshot(common: CommonOpts, outPng: String, width: CGFloat, maxHeight: CGFloat)
    case window(common: CommonOpts, title: String?, readyFile: String?, pidFile: String?, controlFile: String?, dock: DockSpec?, dockStateFile: String?)
}

private func parseArgs() -> Mode {
    let args = Array(CommandLine.arguments.dropFirst())
    guard let first = args.first else {
        fail("Usage:\n  html-render --snapshot <htmlFile> <outPng> [--width 960] [--max-height 6000] [--base-dir <dir>] [--remote-machine <m> --remote-root <r> --hc-bin <p>]\n  html-render --window <htmlFile> [--title <name>] [--base-dir <dir>] [--ready-file <p>] [--pid-file <p>] [--remote-machine <m> --remote-root <r> --hc-bin <p>]")
    }
    var baseDir: String? = nil
    var remoteMachine: String? = nil
    var remoteRoot: String? = nil
    var hcBin: String? = nil

    switch first {
    case "--snapshot":
        guard args.count >= 3 else { fail("Missing arguments for --snapshot") }
        let htmlPath = args[1]
        let outPng = args[2]
        var width: CGFloat = 960
        var maxHeight: CGFloat = 6000
        var i = 3
        while i < args.count {
            switch args[i] {
            case "--width":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 120, v <= 4096 else { fail("Invalid --width") }
                width = CGFloat(v); i += 2
            case "--max-height":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 120, v <= 20000 else { fail("Invalid --max-height") }
                maxHeight = CGFloat(v); i += 2
            case "--base-dir":
                guard i + 1 < args.count else { fail("Missing --base-dir") }
                baseDir = args[i + 1]; i += 2
            case "--remote-machine":
                guard i + 1 < args.count else { fail("Missing --remote-machine") }
                remoteMachine = args[i + 1]; i += 2
            case "--remote-root":
                guard i + 1 < args.count else { fail("Missing --remote-root") }
                remoteRoot = args[i + 1]; i += 2
            case "--hc-bin":
                guard i + 1 < args.count else { fail("Missing --hc-bin") }
                hcBin = args[i + 1]; i += 2
            default:
                fail("Unknown option: \(args[i])")
            }
        }
        return .snapshot(
            common: CommonOpts(htmlPath: htmlPath, directUrl: nil, videoPath: nil, baseDir: baseDir, remoteMachine: remoteMachine, remoteRoot: remoteRoot, hcBin: hcBin),
            outPng: outPng,
            width: width,
            maxHeight: maxHeight
        )

    case "--window":
        guard args.count >= 2 else { fail("Missing arguments for --window") }
        var htmlPath = ""
        var directUrl: String? = nil
        var videoPath: String? = nil
        var i = 1
        if args[1] == "--url" {
            guard args.count >= 3 else { fail("Missing URL after --url") }
            directUrl = args[2]
            i = 3
        } else if args[1] == "--video" {
            guard args.count >= 3 else { fail("Missing path after --video") }
            videoPath = args[2]
            i = 3
        } else {
            htmlPath = args[1]
            i = 2
        }
        var title: String? = nil
        var readyFile: String? = nil
        var pidFile: String? = nil
        var controlFile: String? = nil
        var dockStateFile: String? = nil
        var dockW: CGFloat? = nil
        var dockH: CGFloat? = nil
        var dockRight: CGFloat = 8
        var dockBottom: CGFloat = 8
        var dockRadius: CGFloat = 11
        while i < args.count {
            switch args[i] {
            case "--url":
                guard i + 1 < args.count else { fail("Missing --url") }
                directUrl = args[i + 1]; i += 2
            case "--video":
                guard i + 1 < args.count else { fail("Missing --video") }
                videoPath = args[i + 1]; i += 2
            case "--title":
                guard i + 1 < args.count else { fail("Missing --title") }
                title = args[i + 1]; i += 2
            case "--base-dir":
                guard i + 1 < args.count else { fail("Missing --base-dir") }
                baseDir = args[i + 1]; i += 2
            case "--ready-file":
                guard i + 1 < args.count else { fail("Missing --ready-file") }
                readyFile = args[i + 1]; i += 2
            case "--pid-file":
                guard i + 1 < args.count else { fail("Missing --pid-file") }
                pidFile = args[i + 1]; i += 2
            case "--control-file":
                guard i + 1 < args.count else { fail("Missing --control-file") }
                controlFile = args[i + 1]; i += 2
            case "--dock-state-file":
                guard i + 1 < args.count else { fail("Missing --dock-state-file") }
                dockStateFile = args[i + 1]; i += 2
            case "--dock-width":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 120 else { fail("Invalid --dock-width") }
                dockW = CGFloat(v); i += 2
            case "--dock-height":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 120 else { fail("Invalid --dock-height") }
                dockH = CGFloat(v); i += 2
            case "--dock-right":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 0 else { fail("Invalid --dock-right") }
                dockRight = CGFloat(v); i += 2
            case "--dock-bottom":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 0 else { fail("Invalid --dock-bottom") }
                dockBottom = CGFloat(v); i += 2
            case "--dock-radius":
                guard i + 1 < args.count, let v = Double(args[i + 1]), v >= 0 else { fail("Invalid --dock-radius") }
                dockRadius = CGFloat(v); i += 2
            case "--remote-machine":
                guard i + 1 < args.count else { fail("Missing --remote-machine") }
                remoteMachine = args[i + 1]; i += 2
            case "--remote-root":
                guard i + 1 < args.count else { fail("Missing --remote-root") }
                remoteRoot = args[i + 1]; i += 2
            case "--hc-bin":
                guard i + 1 < args.count else { fail("Missing --hc-bin") }
                hcBin = args[i + 1]; i += 2
            default:
                fail("Unknown option: \(args[i])")
            }
        }
        let dock: DockSpec? = (dockW != nil && dockH != nil)
            ? DockSpec(width: dockW!, height: dockH!, rightInset: dockRight, bottomInset: dockBottom, visible: true, cornerRadius: dockRadius)
            : nil
        return .window(
            common: CommonOpts(htmlPath: htmlPath, directUrl: directUrl, videoPath: videoPath, baseDir: baseDir, remoteMachine: remoteMachine, remoteRoot: remoteRoot, hcBin: hcBin),
            title: title,
            readyFile: readyFile,
            pidFile: pidFile,
            controlFile: controlFile,
            dock: dock,
            dockStateFile: dockStateFile
        )

    default:
        fail("Unknown mode: \(first)")
    }
}

// MARK: - Ephemeral 127.0.0.1 HTTP Server with optional on-demand remote asset proxy

private final class LocalHTTPServer {
    private let configLock = NSLock()
    var baseUrl: URL
    var htmlUrl: URL
    var directUrl: URL?
    var videoUrl: URL?
    var remoteMachine: String?
    var remoteRoot: String?
    var hcBin: String?
    var onOpenRequest: ((CommonOpts, String?, DockSpec?, String?) -> Void)?
    var onDockRequest: (([String: Any]) -> Void)?
    private(set) var port: UInt16 = 0
    private var mediaGen: Int = 1
    private var listenFd: Int32 = -1
    private var stopped = false
    private let queue = DispatchQueue(label: "herdr-preview.http", attributes: .concurrent)
    private let missLock = NSLock()
    private var missCache = Set<String>()

    init(common: CommonOpts) {
        if let u = common.directUrl, !u.isEmpty, let parsed = URL(string: u) {
            self.directUrl = parsed
        } else {
            self.directUrl = nil
        }
        if let vp = common.videoPath, !vp.isEmpty {
            self.videoUrl = URL(fileURLWithPath: vp).standardizedFileURL.resolvingSymlinksInPath()
        } else {
            self.videoUrl = nil
        }
        let pathStr = common.htmlPath.isEmpty ? "/dev/null" : common.htmlPath
        self.htmlUrl = URL(fileURLWithPath: pathStr).standardizedFileURL.resolvingSymlinksInPath()
        if let dir = common.baseDir, !dir.isEmpty {
            self.baseUrl = URL(fileURLWithPath: dir, isDirectory: true).standardizedFileURL.resolvingSymlinksInPath()
        } else {
            self.baseUrl = self.htmlUrl.deletingLastPathComponent()
        }
        self.remoteMachine = common.remoteMachine?.isEmpty == false ? common.remoteMachine : nil
        self.remoteRoot = common.remoteRoot?.isEmpty == false ? common.remoteRoot : nil
        self.hcBin = common.hcBin?.isEmpty == false ? common.hcBin : nil
    }

    func reconfigure(common: CommonOpts) {
        configLock.lock()
        mediaGen += 1
        if let u = common.directUrl, !u.isEmpty, let parsed = URL(string: u) {
            self.directUrl = parsed
        } else {
            self.directUrl = nil
        }
        if let vp = common.videoPath, !vp.isEmpty {
            self.videoUrl = URL(fileURLWithPath: vp).standardizedFileURL.resolvingSymlinksInPath()
        } else {
            self.videoUrl = nil
        }
        let pathStr = common.htmlPath.isEmpty ? "/dev/null" : common.htmlPath
        self.htmlUrl = URL(fileURLWithPath: pathStr).standardizedFileURL.resolvingSymlinksInPath()
        if let dir = common.baseDir, !dir.isEmpty {
            self.baseUrl = URL(fileURLWithPath: dir, isDirectory: true).standardizedFileURL.resolvingSymlinksInPath()
        } else {
            self.baseUrl = self.htmlUrl.deletingLastPathComponent()
        }
        self.remoteMachine = common.remoteMachine?.isEmpty == false ? common.remoteMachine : nil
        self.remoteRoot = common.remoteRoot?.isEmpty == false ? common.remoteRoot : nil
        self.hcBin = common.hcBin?.isEmpty == false ? common.hcBin : nil
        configLock.unlock()
        missLock.lock()
        missCache.removeAll()
        missLock.unlock()
    }

    var isLiveUrl: Bool {
        configLock.lock()
        let live = (directUrl != nil)
        configLock.unlock()
        return live
    }

    var isVideoMode: Bool {
        configLock.lock()
        let vid = (videoUrl != nil)
        configLock.unlock()
        return vid
    }

    var activeFileUrl: URL? {
        configLock.lock()
        let u = videoUrl ?? (directUrl == nil ? htmlUrl : nil)
        configLock.unlock()
        return u
    }

    var entryURL: URL {
        configLock.lock()
        if let du = directUrl {
            configLock.unlock()
            return du
        }
        if videoUrl != nil {
            let gen = mediaGen
            configLock.unlock()
            return URL(string: "http://127.0.0.1:\(port)/__herdr_video__?v=\(gen)")!
        }
        let bUrl = baseUrl
        let hUrl = htmlUrl
        configLock.unlock()
        let basePath = bUrl.path.hasSuffix("/") ? bUrl.path : bUrl.path + "/"
        let rel: String
        if hUrl.path.hasPrefix(basePath) {
            rel = String(hUrl.path.dropFirst(basePath.count))
        } else {
            rel = hUrl.lastPathComponent
        }
        let encoded = rel.split(separator: "/").map {
            String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0)
        }.joined(separator: "/")
        return URL(string: "http://127.0.0.1:\(port)/\(encoded)")!
    }

    func start() -> Bool {
        signal(SIGPIPE, SIG_IGN)
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0 else {
            Darwin.close(fd)
            return false
        }
        guard Darwin.listen(fd, 64) == 0 else {
            Darwin.close(fd)
            return false
        }

        var bound = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameRes = withUnsafeMutablePointer(to: &bound) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        guard nameRes == 0 else {
            Darwin.close(fd)
            return false
        }
        self.port = UInt16(bigEndian: bound.sin_port)
        self.listenFd = fd

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.acceptLoop()
        }
        return true
    }

    func stop() {
        stopped = true
        if listenFd >= 0 {
            Darwin.close(listenFd)
            listenFd = -1
        }
    }

    private func acceptLoop() {
        while !stopped && listenFd >= 0 {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFd = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(listenFd, $0, &clientLen)
                }
            }
            if clientFd < 0 {
                if stopped { break }
                continue
            }
            queue.async { [weak self] in
                self?.handleClient(clientFd)
            }
        }
    }

    private func handleClient(_ fd: Int32) {
        defer { Darwin.close(fd) }
        var tv = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var buf = [UInt8](repeating: 0, count: 16384)
        var raw = Data()
        var headerEnd: Int? = nil
        var contentLength = 0
        var rangeHeader: String? = nil
        while raw.count < 65536 {
            let n = Darwin.read(fd, &buf, buf.count)
            if n <= 0 { break }
            raw.append(contentsOf: buf[0..<n])
            if headerEnd == nil {
                if let range = raw.range(of: Data("\r\n\r\n".utf8)) {
                    headerEnd = range.upperBound
                    let hdr = String(decoding: raw[0..<range.lowerBound], as: UTF8.self)
                    for line in hdr.split(separator: "\r\n") {
                        let lower = line.lowercased()
                        if lower.hasPrefix("content-length:") {
                            contentLength = Int(lower.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
                        } else if lower.hasPrefix("range:") {
                            rangeHeader = String(line.dropFirst("range:".count)).trimmingCharacters(in: .whitespaces)
                        }
                    }
                } else if let range = raw.range(of: Data("\n\n".utf8)) {
                    headerEnd = range.upperBound
                    let hdr = String(decoding: raw[0..<range.lowerBound], as: UTF8.self)
                    for line in hdr.split(separator: "\n") {
                        let lower = line.lowercased()
                        if lower.hasPrefix("content-length:") {
                            contentLength = Int(lower.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
                        } else if lower.hasPrefix("range:") {
                            rangeHeader = String(line.dropFirst("range:".count)).trimmingCharacters(in: .whitespaces)
                        }
                    }
                }
            }
            if let end = headerEnd, raw.count >= end + contentLength { break }
        }
        guard !raw.isEmpty else { return }
        let reqText = String(decoding: raw, as: UTF8.self)
        guard let firstLine = reqText.split(separator: "\r\n", maxSplits: 1).first ?? reqText.split(separator: "\n", maxSplits: 1).first else {
            return
        }
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else { return }
        let method = String(parts[0]).uppercased()
        guard method == "GET" || method == "HEAD" || method == "POST" else {
            sendResponse(fd, status: "405 Method Not Allowed", contentType: "text/plain; charset=utf-8", body: Data("Method Not Allowed".utf8), headOnly: false)
            return
        }
        let rawTarget = String(parts[1])
        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"

        // Control endpoint to hot-swap an HTML page in the already-warm WKWebView (< 30ms!).
        if method == "POST" && pathOnly == "/__herdr_open__" {
            let bodyStart = reqText.range(of: "\r\n\r\n")?.upperBound ?? reqText.range(of: "\n\n")?.upperBound
            let bodyText = bodyStart.map { String(reqText[$0...]) } ?? ""
            if let data = bodyText.data(using: .utf8),
               let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                let htmlPath = (obj["htmlPath"] as? String) ?? ""
                let directUrl = (obj["url"] as? String)
                let videoPath = (obj["videoPath"] as? String)
                let hasTarget = !htmlPath.isEmpty
                    || (directUrl != nil && !directUrl!.isEmpty)
                    || (videoPath != nil && !videoPath!.isEmpty)
                guard hasTarget else {
                    sendResponse(fd, status: "400 Bad Request", contentType: "text/plain; charset=utf-8", body: Data("Bad payload".utf8), headOnly: false)
                    return
                }
                let common = CommonOpts(
                    htmlPath: htmlPath,
                    directUrl: directUrl,
                    videoPath: videoPath,
                    baseDir: obj["baseDir"] as? String,
                    remoteMachine: obj["remoteMachine"] as? String,
                    remoteRoot: obj["remoteRoot"] as? String,
                    hcBin: obj["hcBin"] as? String
                )
                let title = obj["title"] as? String
                let dockStateFile = obj["dockStateFile"] as? String
                var dock: DockSpec? = nil
                if let d = obj["dock"] as? [String: Any],
                   let w = (d["width"] as? NSNumber)?.doubleValue, w >= 120,
                   let h = (d["height"] as? NSNumber)?.doubleValue, h >= 120 {
                    dock = DockSpec(
                        width: CGFloat(w),
                        height: CGFloat(h),
                        rightInset: CGFloat((d["rightInset"] as? NSNumber)?.doubleValue ?? 8),
                        bottomInset: CGFloat((d["bottomInset"] as? NSNumber)?.doubleValue ?? 8),
                        visible: (d["visible"] as? Bool) ?? true,
                        cornerRadius: CGFloat((d["cornerRadius"] as? NSNumber)?.doubleValue ?? 11)
                    )
                }
                onOpenRequest?(common, title, dock, dockStateFile)
                sendResponse(fd, status: "200 OK", contentType: "application/json", body: Data("{\"ok\":true}".utf8), headOnly: false)
            } else {
                sendResponse(fd, status: "400 Bad Request", contentType: "text/plain; charset=utf-8", body: Data("Bad payload".utf8), headOnly: false)
            }
            return
        }

        // Control endpoint to update right-sidebar dock geometry or execute toolbar commands.
        if method == "POST" && pathOnly == "/__herdr_dock__" {
            let bodyStart = reqText.range(of: "\r\n\r\n")?.upperBound ?? reqText.range(of: "\n\n")?.upperBound
            let bodyText = bodyStart.map { String(reqText[$0...]) } ?? ""
            if let data = bodyText.data(using: .utf8),
               let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                onDockRequest?(obj)
                sendResponse(fd, status: "200 OK", contentType: "application/json", body: Data("{\"ok\":true}".utf8), headOnly: false)
            } else {
                sendResponse(fd, status: "400 Bad Request", contentType: "text/plain; charset=utf-8", body: Data("Bad payload".utf8), headOnly: false)
            }
            return
        }

        if pathOnly == "/__herdr_video__" {
            configLock.lock()
            let vUrl = videoUrl
            let gen = mediaGen
            configLock.unlock()
            let fileName = (vUrl?.lastPathComponent ?? "video")
                .replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
            let page = """
            <!doctype html><html><head><meta charset="utf-8"><title>\(fileName)</title><style>
            html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0b0d12;color:#e5e7eb;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;user-select:none}
            .stage{position:relative;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0d12}
            video{width:100%;height:100%;object-fit:contain;outline:none;background:#0b0d12}
            .hud{position:fixed;top:10px;right:10px;display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:8px;background:rgba(17,19,24,.78);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.12);font-size:11px;color:#cbd5e1;opacity:0;transition:opacity .18s ease;z-index:10}
            .stage:hover .hud,.hud:focus-within,.hud.show{opacity:1}
            .hud button{appearance:none;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.07);color:#f1f5f9;border-radius:5px;padding:2px 7px;font-size:11px;cursor:pointer;font-variant-numeric:tabular-nums}
            .hud button:hover{background:rgba(255,255,255,.18)}
            .hud button.on{background:rgba(56,189,248,.24);border-color:rgba(56,189,248,.6);color:#7dd3fc}
            .err{display:none;position:fixed;inset:0;padding:24px;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;background:#0b0d12;z-index:20}
            .err.show{display:flex}
            .err h3{margin:0;font-size:14px;font-weight:600;color:#f8fafc}
            .err p{margin:0;max-width:420px;font-size:12px;line-height:1.5;color:#94a3b8}
            </style></head><body>
            <div class="stage">
              <video id="v" controls autoplay playsinline preload="metadata" src="/__herdr_media__?v=\(gen)"></video>
              <div class="hud" id="hud">
                <span id="meta">Loading…</span>
                <button id="rate" title="Cycle playback speed ([ / ])">1×</button>
                <button id="loop" title="Toggle loop (L)">Loop</button>
              </div>
              <div class="err" id="err">
                <h3>Unable to decode this video in WebKit</h3>
                <p>Some containers or codecs (such as MKV / VP9 / AV1) require an external player. Click the Open App (↗) button in the toolbar to play <b>\(fileName)</b> in QuickTime, IINA, or VLC.</p>
              </div>
            </div>
            <script>
            (function(){
              var v=document.getElementById('v'), meta=document.getElementById('meta'), rateBtn=document.getElementById('rate'), loopBtn=document.getElementById('loop'), err=document.getElementById('err'), hud=document.getElementById('hud');
              var rates=[0.5,0.75,1,1.25,1.5,2], ri=2;
              function fmt(s){ if(!isFinite(s)||s<0)return ''; var m=Math.floor(s/60), r=Math.floor(s%60), h=Math.floor(m/60); m%=60; return h>0?(h+':'+String(m).padStart(2,'0')+':'+String(r).padStart(2,'0')):(m+':'+String(r).padStart(2,'0')); }
              function updMeta(){ var parts=[]; if(v.videoWidth&&v.videoHeight)parts.push(v.videoWidth+'×'+v.videoHeight); if(isFinite(v.duration)&&v.duration>0)parts.push(fmt(v.duration)); meta.textContent=parts.join(' · ')||'Ready'; }
              function setRate(idx){ ri=(idx+rates.length)%rates.length; v.playbackRate=rates[ri]; rateBtn.textContent=rates[ri]+'×'; }
              v.addEventListener('loadedmetadata', updMeta);
              v.addEventListener('error', function(){ err.classList.add('show'); });
              rateBtn.addEventListener('click', function(e){ e.stopPropagation(); setRate(ri+1); });
              loopBtn.addEventListener('click', function(e){ e.stopPropagation(); v.loop=!v.loop; loopBtn.classList.toggle('on', v.loop); });
              var hudTimer=null;
              function flashHud(){ hud.classList.add('show'); clearTimeout(hudTimer); hudTimer=setTimeout(function(){ hud.classList.remove('show'); }, 1500); }
              document.addEventListener('keydown', function(e){
                if(e.metaKey||e.ctrlKey||e.altKey)return;
                var k=e.key.toLowerCase();
                if(k===' '||k==='k'){ e.preventDefault(); if(v.paused)v.play().catch(function(){}); else v.pause(); flashHud(); }
                else if(e.key==='ArrowLeft'){ e.preventDefault(); v.currentTime=Math.max(0, v.currentTime-5); flashHud(); }
                else if(e.key==='ArrowRight'){ e.preventDefault(); v.currentTime=Math.min(v.duration||0, v.currentTime+5); flashHud(); }
                else if(k==='j'){ e.preventDefault(); v.currentTime=Math.max(0, v.currentTime-10); flashHud(); }
                else if(k==='l'){ e.preventDefault(); v.loop=!v.loop; loopBtn.classList.toggle('on', v.loop); flashHud(); }
                else if(k==='m'){ e.preventDefault(); v.muted=!v.muted; flashHud(); }
                else if(k==='['){ e.preventDefault(); setRate(Math.max(0, ri-1)); flashHud(); }
                else if(k===']'){ e.preventDefault(); setRate(Math.min(rates.length-1, ri+1)); flashHud(); }
                else if(k>='0'&&k<='9'&&isFinite(v.duration)&&v.duration>0){ e.preventDefault(); v.currentTime=v.duration*(Number(k)/10); flashHud(); }
              });
            })();
            </script></body></html>
            """
            sendResponse(fd, status: "200 OK", contentType: "text/html; charset=utf-8", body: Data(page.utf8), headOnly: method == "HEAD")
            return
        }

        if pathOnly == "/__herdr_media__" {
            configLock.lock()
            let vUrl = videoUrl
            configLock.unlock()
            guard let targetUrl = vUrl, FileManager.default.isReadableFile(atPath: targetUrl.path) else {
                sendResponse(fd, status: "404 Not Found", contentType: "text/plain; charset=utf-8", body: Data("Not Found".utf8), headOnly: method == "HEAD")
                return
            }
            streamFile(fd, url: targetUrl, rangeHeader: rangeHeader, headOnly: method == "HEAD")
            return
        }

        if pathOnly == "/__herdr_source__" {
            let html = (try? String(contentsOf: htmlUrl, encoding: .utf8)) ?? ""
            let escaped = html
                .replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
            let page = """
            <!doctype html><html><head><meta charset="utf-8"><style>
            :root{color-scheme:light dark}
            body{margin:0;padding:16px 20px;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;background:#111318;color:#e5e7eb}
            @media(prefers-color-scheme:light){body{background:#fafafa;color:#111827}}
            pre{margin:0;white-space:pre-wrap;word-break:break-word;tab-size:2}
            </style></head><body><pre>\(escaped)</pre></body></html>
            """
            sendResponse(fd, status: "200 OK", contentType: "text/html; charset=utf-8", body: Data(page.utf8), headOnly: method == "HEAD")
            return
        }

        let decoded = pathOnly.removingPercentEncoding ?? pathOnly
        let cleanParts = decoded.split(separator: "/").reduce(into: [String]()) { acc, seg in
            let s = String(seg)
            if s.isEmpty || s == "." { return }
            if s == ".." { if !acc.isEmpty { acc.removeLast() }; return }
            acc.append(s)
        }
        let relPath = cleanParts.joined(separator: "/")

        var candidate = relPath.isEmpty ? htmlUrl : baseUrl.appendingPathComponent(relPath).standardizedFileURL
        let basePrefix = baseUrl.path.hasSuffix("/") ? baseUrl.path : baseUrl.path + "/"
        if candidate.path != htmlUrl.path && !candidate.path.hasPrefix(basePrefix) && candidate.path != baseUrl.path {
            sendResponse(fd, status: "403 Forbidden", contentType: "text/plain; charset=utf-8", body: Data("Forbidden".utf8), headOnly: method == "HEAD")
            return
        }

        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDir), isDir.boolValue {
            candidate = candidate.appendingPathComponent("index.html")
        }

        if !FileManager.default.isReadableFile(atPath: candidate.path), !relPath.isEmpty {
            _ = fetchRemoteAssetOnDemand(relPath: relPath, localDest: candidate)
        }

        guard FileManager.default.isReadableFile(atPath: candidate.path) else {
            sendResponse(fd, status: "404 Not Found", contentType: "text/plain; charset=utf-8", body: Data("Not Found".utf8), headOnly: method == "HEAD")
            return
        }
        streamFile(fd, url: candidate, rangeHeader: rangeHeader, headOnly: method == "HEAD")
    }

    private func fetchRemoteAssetOnDemand(relPath: String, localDest: URL) -> Bool {
        guard let machine = remoteMachine, let root = remoteRoot else { return false }
        missLock.lock()
        if missCache.contains(relPath) {
            missLock.unlock()
            return false
        }
        missLock.unlock()

        let hc = hcBin ?? (NSHomeDirectory() + "/.local/bin/hc")
        guard FileManager.default.isExecutableFile(atPath: hc) else { return false }
        let remotePath = (root.hasSuffix("/") ? String(root.dropLast()) : root) + "/" + relPath

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: hc)
        proc.arguments = [
            "exec", "--on", machine, "--timeout", "10", "--",
            "/bin/sh", "-c", "[ -f \"$1\" ] && [ -r \"$1\" ] && [ \"$(wc -c <\"$1\")\" -le 26214400 ] && exec cat <\"$1\"",
            "sh", remotePath,
        ]
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
        } catch {
            return false
        }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 {
            missLock.lock()
            missCache.insert(relPath)
            missLock.unlock()
            return false
        }
        do {
            try FileManager.default.createDirectory(at: localDest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: localDest, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    private func streamFile(_ fd: Int32, url: URL, rangeHeader: String?, headOnly: Bool) {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let totalSize = (attrs[.size] as? NSNumber)?.int64Value,
              totalSize >= 0 else {
            sendResponse(fd, status: "404 Not Found", contentType: "text/plain; charset=utf-8", body: Data("Not Found".utf8), headOnly: headOnly)
            return
        }
        let mime = mimeType(for: url.pathExtension.lowercased())
        if totalSize == 0 {
            let header = "HTTP/1.1 200 OK\r\nContent-Type: \(mime)\r\nContent-Length: 0\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            _ = writeAll(fd, Data(header.utf8))
            return
        }

        var start: Int64 = 0
        var end: Int64 = totalSize - 1
        var isPartial = false

        if let rh = rangeHeader, rh.lowercased().hasPrefix("bytes=") {
            let spec = rh.dropFirst("bytes=".count).split(separator: ",", maxSplits: 1).first.map(String.init) ?? ""
            let bounds = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            if bounds.count == 2 {
                let sStr = bounds[0].trimmingCharacters(in: .whitespaces)
                let eStr = bounds[1].trimmingCharacters(in: .whitespaces)
                var valid = false
                if sStr.isEmpty, let suffix = Int64(eStr), suffix > 0 {
                    start = max(0, totalSize - suffix)
                    end = totalSize - 1
                    valid = true
                } else if let s = Int64(sStr), s >= 0, s < totalSize {
                    start = s
                    if eStr.isEmpty {
                        // Cap open-ended range chunks to 8 MB so AVFoundation / WKWebView gets fast seek responses.
                        end = min(totalSize - 1, start + 8 * 1024 * 1024 - 1)
                        valid = true
                    } else if let e = Int64(eStr), e >= start {
                        end = min(totalSize - 1, e)
                        valid = true
                    }
                }
                if valid {
                    isPartial = true
                } else {
                    let hdr = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */\(totalSize)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    _ = writeAll(fd, Data(hdr.utf8))
                    return
                }
            }
        }

        let contentLength = end - start + 1
        let status = isPartial ? "206 Partial Content" : "200 OK"
        var header = "HTTP/1.1 \(status)\r\nContent-Type: \(mime)\r\nContent-Length: \(contentLength)\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n"
        if isPartial {
            header += "Content-Range: bytes \(start)-\(end)/\(totalSize)\r\n"
        }
        header += "\r\n"
        guard writeAll(fd, Data(header.utf8)) else { return }
        if headOnly { return }

        guard let handle = try? FileHandle(forReadingFrom: url) else { return }
        defer { try? handle.close() }
        do {
            if start > 0 {
                try handle.seek(toOffset: UInt64(start))
            }
            var remaining = contentLength
            let chunkSize = 262_144
            while remaining > 0 {
                let toRead = Int(min(Int64(chunkSize), remaining))
                guard let chunk = try handle.read(upToCount: toRead), !chunk.isEmpty else { break }
                if !writeAll(fd, chunk) { break }
                remaining -= Int64(chunk.count)
            }
        } catch {
            return
        }
    }

    private func sendResponse(_ fd: Int32, status: String, contentType: String, body: Data, headOnly: Bool) {
        let header = "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        guard writeAll(fd, Data(header.utf8)) else { return }
        if !headOnly && !body.isEmpty {
            _ = writeAll(fd, body)
        }
    }

    @discardableResult
    private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
        var ok = true
        data.withUnsafeBytes { raw in
            guard let ptr = raw.baseAddress else { return }
            var sent = 0
            while sent < data.count {
                let w = Darwin.write(fd, ptr.advanced(by: sent), data.count - sent)
                if w <= 0 {
                    ok = false
                    break
                }
                sent += w
            }
        }
        return ok
    }

    private func mimeType(for ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs", "cjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json", "map": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "bmp": return "image/bmp"
        case "ico": return "image/x-icon"
        case "wasm": return "application/wasm"
        case "woff": return "font/woff"
        case "woff2": return "font/woff2"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "aac": return "audio/aac"
        case "flac": return "audio/flac"
        case "wav": return "audio/wav"
        case "ogg": return "audio/ogg"
        case "mp4": return "video/mp4"
        case "m4v": return "video/x-m4v"
        case "mov": return "video/quicktime"
        case "webm": return "video/webm"
        case "ogv": return "video/ogg"
        case "mkv": return "video/x-matroska"
        case "xml": return "application/xml; charset=utf-8"
        case "csv": return "text/csv; charset=utf-8"
        case "md", "markdown", "txt": return "text/plain; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}

// MARK: - Offscreen Snapshot Controller (with rAF pump so Canvas/animations render properly)

private let snapshotRafShimJS = """
(function() {
  var origRAF = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  var origCAF = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;
  var nextId = 1;
  var active = new Map();
  window.requestAnimationFrame = function(cb) {
    var id = nextId++;
    var entry = { done: false, rafId: null, timerId: null };
    active.set(id, entry);
    var run = function(ts) {
      if (entry.done) return;
      entry.done = true;
      active.delete(id);
      if (entry.timerId !== null) clearTimeout(entry.timerId);
      if (entry.rafId !== null && origCAF) origCAF(entry.rafId);
      try { cb(typeof ts === "number" ? ts : performance.now()); } catch (e) {}
    };
    if (origRAF) entry.rafId = origRAF(run);
    entry.timerId = setTimeout(function() { run(performance.now()); }, 16);
    return id;
  };
  window.cancelAnimationFrame = function(id) {
    var entry = active.get(id);
    if (!entry) return;
    entry.done = true;
    active.delete(id);
    if (entry.timerId !== null) clearTimeout(entry.timerId);
    if (entry.rafId !== null && origCAF) origCAF(entry.rafId);
  };
})();
"""

private final class SnapshotController: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let server: LocalHTTPServer
    let outUrl: URL
    let width: CGFloat
    let maxHeight: CGFloat
    var hostWindow: NSWindow?
    var webView: WKWebView?
    var finished = false

    init(common: CommonOpts, outPng: String, width: CGFloat, maxHeight: CGFloat) {
        self.server = LocalHTTPServer(common: common)
        self.outUrl = URL(fileURLWithPath: outPng).standardizedFileURL
        self.width = width
        self.maxHeight = maxHeight
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if !server.isLiveUrl {
            guard FileManager.default.isReadableFile(atPath: server.htmlUrl.path) else {
                fail("HTML file is not readable: \(server.htmlUrl.path)")
            }
        }
        guard server.start() else {
            fail("Failed to start local HTTP server")
        }

        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 9.0) {
            FileHandle.standardError.write(Data("Snapshot timed out after 9s\n".utf8))
            _exit(2)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 7.0) { [weak self] in
            guard let self = self, !self.finished else { return }
            self.captureNow()
        }

        let initialFrame = NSRect(x: -16000, y: -16000, width: width, height: 720)
        let win = NSWindow(
            contentRect: initialFrame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        // Non-zero tiny alpha keeps WebKit painting offscreen while remaining invisible off-screen.
        win.alphaValue = 0.01
        win.ignoresMouseEvents = true
        win.hasShadow = false
        win.collectionBehavior = [.transient, .ignoresCycle]

        let ucc = WKUserContentController()
        ucc.addUserScript(WKUserScript(source: snapshotRafShimJS, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let config = WKWebViewConfiguration()
        config.userContentController = ucc
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: 720), configuration: config)
        wv.navigationDelegate = self
        wv.wantsLayer = true
        win.contentView = wv
        win.orderBack(nil)

        self.hostWindow = win
        self.webView = wv

        wv.load(URLRequest(url: server.entryURL))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        server.stop()
        fail("Navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        server.stop()
        fail("Failed to load HTML: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // Wait 380ms so Canvas/rAF games, dynamic scripts, fonts, and images finish initial frames.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.38) { [weak self] in
            self?.measureAndCapture()
        }
    }

    private func measureAndCapture() {
        guard !finished, let wv = webView else { return }
        let measureJs = """
        (function() {
          var b = document.body, d = document.documentElement;
          var bStyle = b ? getComputedStyle(b) : null;
          var dStyle = d ? getComputedStyle(d) : null;
          var bg = (bStyle && bStyle.backgroundColor) || "";
          var bgImg = (bStyle && bStyle.backgroundImage) || "none";
          var dbg = (dStyle && dStyle.backgroundColor) || "";
          var dbgImg = (dStyle && dStyle.backgroundImage) || "none";
          var bTransparent = (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") && (!bgImg || bgImg === "none");
          var dTransparent = (!dbg || dbg === "rgba(0, 0, 0, 0)" || dbg === "transparent") && (!dbgImg || dbgImg === "none");
          if (bTransparent && dTransparent && d) {
            d.style.backgroundColor = "#ffffff";
          } else if (!bTransparent && dTransparent && d && bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
            d.style.backgroundColor = bg;
          }
          var vh = window.innerHeight || 720;
          var bOff = b ? b.offsetHeight : 0;
          var dOff = d ? d.offsetHeight : 0;
          var bScroll = b ? b.scrollHeight : 0;
          var dScroll = d ? d.scrollHeight : 0;
          if (dScroll <= vh && bScroll <= vh && bOff > 0 && bOff < vh) {
            var marginBottom = bStyle ? (parseFloat(bStyle.marginTop) || 0) + (parseFloat(bStyle.marginBottom) || 0) : 0;
            var maxBottom = Math.ceil(b.getBoundingClientRect().bottom + window.scrollY + marginBottom);
            return Math.max(bOff + Math.ceil(marginBottom), maxBottom);
          }
          return Math.max(bScroll, bOff, dScroll, dOff);
        })()
        """
        wv.evaluateJavaScript(measureJs) { [weak self] result, _ in
            guard let self = self, !self.finished else { return }
            let rawHeight: CGFloat
            if let num = result as? NSNumber {
                rawHeight = CGFloat(truncating: num)
            } else if let dbl = result as? Double {
                rawHeight = CGFloat(dbl)
            } else {
                rawHeight = 720
            }
            let targetHeight = min(self.maxHeight, max(120, ceil(rawHeight)))
            self.hostWindow?.setContentSize(NSSize(width: self.width, height: targetHeight))
            wv.frame = NSRect(x: 0, y: 0, width: self.width, height: targetHeight)
            wv.layoutSubtreeIfNeeded()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.10) { [weak self] in
                self?.captureNow(height: targetHeight)
            }
        }
    }

    private func captureNow(height: CGFloat? = nil) {
        guard !finished, let wv = webView else { return }
        finished = true
        let h = height ?? max(120, min(maxHeight, wv.bounds.height))
        let snap = WKSnapshotConfiguration()
        snap.rect = NSRect(x: 0, y: 0, width: width, height: h)
        snap.snapshotWidth = NSNumber(value: Double(width))
        wv.takeSnapshot(with: snap) { [weak self] image, error in
            guard let self = self else { _exit(1) }
            self.server.stop()
            if let error = error {
                fail("Snapshot failed: \(error.localizedDescription)")
            }
            guard let image = image,
                  let tiff = image.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else {
                fail("Failed to encode PNG snapshot")
            }
            do {
                try FileManager.default.createDirectory(at: self.outUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
                try png.write(to: self.outUrl, options: .atomic)
                _exit(0)
            } catch {
                fail("Failed to write PNG: \(error.localizedDescription)")
            }
        }
    }
}

// MARK: - Live Interactive WKWebView Window (Docked Right-Sidebar + Floating Window)

private final class PreviewWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func keyDown(with event: NSEvent) {
        // Swallow unhandled keys that bubble out of WKWebView so AppKit does not NSBeep().
    }

    override func doCommand(by selector: Selector) {
        // Swallow unhandled key commands bubbled from WKWebView without NSBeep().
    }

    override func noResponder(for eventSelector: Selector) {
        // Suppress NSBeep() when no responder claims a bubbled key event.
    }
}

private struct HerdrDockSnapshot {
    let number: Int
    let bounds: CGRect
    let pid: pid_t
    let occluded: Bool
    let dockVisibleAboveHerdr: Bool
}

private func inspectHerdrDockState(spec: DockSpec, dockWinNumber: Int) -> HerdrDockSnapshot? {
    let myPid = getpid()
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var bestIdx = -1
    var bestNum = 0
    var bestBounds: CGRect = .zero
    var bestPid: pid_t = 0
    var bestArea: CGFloat = 0
    var myIdx: Int? = nil

    for (idx, w) in list.enumerated() {
        let num = (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
        if dockWinNumber > 0 && num == dockWinNumber {
            myIdx = idx
            continue
        }
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        if layer != 0 { continue }
        let pid = pid_t((w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1)
        if pid == myPid { continue }
        let owner = (w[kCGWindowOwnerName as String] as? String ?? "").lowercased()
        guard owner == "herdr" || owner == "herdr-app" || owner == "herdr desktop" else { continue }
        guard let bDict = w[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
              rect.width >= 300, rect.height >= 200 else { continue }
        let area = rect.width * rect.height
        if area > bestArea {
            bestArea = area
            bestIdx = idx
            bestNum = num
            bestBounds = rect
            bestPid = pid
        }
    }
    guard bestIdx >= 0 else { return nil }

    // Exact CG-coordinate rectangle occupied by the docked WebView inside Herdr's right sidebar.
    let dockCGRect = CGRect(
        x: bestBounds.origin.x + bestBounds.size.width - spec.rightInset - spec.width,
        y: bestBounds.origin.y + bestBounds.size.height - spec.bottomInset - spec.height,
        width: spec.width,
        height: spec.height
    )

    // Only hide the docked WebView when another normal app window ABOVE Herdr actually overlaps it.
    // Windows on another monitor (or side-by-side without covering the sidebar) never hide the WebView!
    var occluded = false
    for idx in 0..<bestIdx {
        let w = list[idx]
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        if layer != 0 { continue }
        let pid = pid_t((w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1)
        if pid == myPid || pid == bestPid { continue }
        let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        if alpha <= 0.01 { continue }
        guard let bDict = w[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bDict as CFDictionary),
              rect.width >= 60, rect.height >= 60 else { continue }
        let inter = rect.intersection(dockCGRect)
        if !inter.isNull && inter.width >= 16 && inter.height >= 16 {
            occluded = true
            break
        }
    }

    let aboveHerdr = (myIdx != nil && myIdx! < bestIdx)
    return HerdrDockSnapshot(
        number: bestNum,
        bounds: bestBounds,
        pid: bestPid,
        occluded: occluded,
        dockVisibleAboveHerdr: aboveHerdr
    )
}

private final class InteractiveController: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    let server: LocalHTTPServer
    var customTitle: String?
    let readyFile: String?
    let pidFile: String?
    let controlFile: String?
    var dockStateFile: String?
    var dockSpec: DockSpec?
    var isDocked: Bool
    var floatingWindow: PreviewWindow?
    var floatingRoot: NSView?
    var dockWindow: PreviewWindow?
    var dockRoot: NSView?
    var webView: WKWebView?
    var titleLabel: NSTextField?
    var zoomLabel: NSTextField?
    var backBtn: NSButton?
    var fwdBtn: NSButton?
    var zoomOutBtn: NSButton?
    var zoomInBtn: NSButton?
    var sourceBtn: NSButton?
    var folderBtn: NSButton?
    var browserBtn: NSButton?
    var pinBtn: NSButton?
    var dockBtn: NSButton?
    var alwaysOnTop = true
    var dockAutoFit = true
    var fitRefW: CGFloat = 0
    var fitRefH: CGFloat = 0
    var fitMeasureGen: Int = 0
    var showingSource = false
    var signaledReady = false
    var isHiddenIdle = false
    var idleTimer: DispatchWorkItem?
    var dockTrackTimer: Timer?
    var lastDockFrame: NSRect = .zero
    var lastDockCornerRadius: CGFloat = -1
    var lastHerdrWinNum: Int = 0
    var activityToken: NSObjectProtocol?
    private let toolbarHeight: CGFloat = 38

    var window: NSWindow? { isDocked ? dockWindow : floatingWindow }

    init(common: CommonOpts, title: String?, readyFile: String?, pidFile: String?, controlFile: String?, dock: DockSpec?, dockStateFile: String?) {
        self.server = LocalHTTPServer(common: common)
        self.customTitle = title
        self.readyFile = readyFile
        self.pidFile = pidFile
        self.controlFile = controlFile
        self.dockSpec = dock
        self.isDocked = (dock != nil)
        self.dockStateFile = dockStateFile
        super.init()
    }

    private func writeDockState(_ state: String) {
        guard let f = dockStateFile, !f.isEmpty else { return }
        let dir = URL(fileURLWithPath: f).deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? "\(state)\n".write(toFile: f, atomically: true, encoding: .utf8)
    }

    private func writeControlInfo() {
        guard let cf = controlFile, !cf.isEmpty else { return }
        let dir = URL(fileURLWithPath: cf).deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? "\(server.port)\n\(getpid())\n".write(toFile: cf, atomically: true, encoding: .utf8)
    }

    private func removeControlInfo() {
        if let cf = controlFile, !cf.isEmpty {
            try? FileManager.default.removeItem(atPath: cf)
        }
    }

    private func cancelIdleExit() {
        idleTimer?.cancel()
        idleTimer = nil
    }

    private func scheduleIdleExit() {
        cancelIdleExit()
        let work = DispatchWorkItem { [weak self] in
            self?.stopDockTracking()
            self?.removeControlInfo()
            self?.server.stop()
            NSApp.terminate(nil)
        }
        idleTimer = work
        // Keep WKWebView warm for 10 minutes after closing so next HTML click opens in ~30ms!
        DispatchQueue.main.asyncAfter(deadline: .now() + 600, execute: work)
    }

    private func replacePreviousWindowIfNeeded() {
        guard let pf = pidFile, !pf.isEmpty else { return }
        if let text = try? String(contentsOfFile: pf, encoding: .utf8),
           let oldPid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)),
           oldPid > 1, oldPid != getpid() {
            Darwin.kill(oldPid, SIGTERM)
        }
        let dir = URL(fileURLWithPath: pf).deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? "\(getpid())\n".write(toFile: pf, atomically: true, encoding: .utf8)
    }

    private func signalReadyIfNeeded() {
        guard !signaledReady else { return }
        signaledReady = true
        if let rf = readyFile, !rf.isEmpty {
            try? "ready\n".write(toFile: rf, atomically: true, encoding: .utf8)
        }
    }

    private func startDockTracking() {
        if dockTrackTimer != nil { return }
        dockTrackTimer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            self?.syncDockPosition(reorder: false)
        }
    }

    private func stopDockTracking() {
        dockTrackTimer?.invalidate()
        dockTrackTimer = nil
    }

    private func computeDockFrame(herdrBounds: CGRect, spec: DockSpec) -> NSRect {
        let primaryH = NSScreen.screens.first(where: { $0.frame.origin == .zero })?.frame.height
            ?? NSScreen.screens.first?.frame.height ?? 1080
        let cgX = herdrBounds.origin.x + herdrBounds.size.width - spec.rightInset - spec.width
        let cgY = herdrBounds.origin.y + herdrBounds.size.height - spec.bottomInset - spec.height
        return NSRect(x: cgX, y: primaryH - cgY - spec.height, width: spec.width, height: spec.height)
    }

    private func syncDockPosition(reorder: Bool) {
        guard isDocked, !isHiddenIdle, let dw = dockWindow, let spec = dockSpec else { return }
        if !spec.visible {
            if dw.isVisible { dw.orderOut(nil) }
            return
        }
        guard let herdr = inspectHerdrDockState(spec: spec, dockWinNumber: dw.windowNumber) else {
            if dw.isVisible { dw.orderOut(nil) }
            return
        }
        let target = computeDockFrame(herdrBounds: herdr.bounds, spec: spec)
        let frameChanged = abs(target.origin.x - lastDockFrame.origin.x) > 0.5
            || abs(target.origin.y - lastDockFrame.origin.y) > 0.5
            || abs(target.size.width - lastDockFrame.size.width) > 0.5
            || abs(target.size.height - lastDockFrame.size.height) > 0.5
        if frameChanged {
            lastDockFrame = target
            dw.setFrame(target, display: true)
            if let root = dockRoot {
                root.frame = NSRect(origin: .zero, size: target.size)
                webView?.frame = root.bounds
            }
            applyCurrentFitZoom()
        }
        if abs(spec.cornerRadius - lastDockCornerRadius) > 0.5, let layer = dockRoot?.layer {
            lastDockCornerRadius = spec.cornerRadius
            layer.cornerRadius = spec.cornerRadius
            layer.maskedCorners = [.layerMaxXMinYCorner]
            layer.masksToBounds = true
        }
        // Keep the docked WebView visible above Herdr whenever Herdr's sidebar isn't covered by
        // another app window — even when another app is active on a second monitor or side-by-side!
        // Only hide when another app window above Herdr actually overlaps the sidebar rectangle.
        if herdr.occluded {
            if dw.level != .normal { dw.level = .normal }
            if dw.isVisible { dw.orderOut(nil) }
        } else {
            if dw.level != .floating { dw.level = .floating }
            if reorder || !dw.isVisible || !herdr.dockVisibleAboveHerdr || herdr.number != lastHerdrWinNum {
                lastHerdrWinNum = herdr.number
                dw.orderFrontRegardless()
            }
        }
    }

    private func attachWebView(docked: Bool) {
        isDocked = docked
        guard let wv = webView else { return }
        if docked {
            floatingWindow?.orderOut(nil)
            if let root = dockRoot {
                if wv.superview !== root {
                    wv.removeFromSuperview()
                    wv.frame = root.bounds
                    wv.autoresizingMask = [.width, .height]
                    root.addSubview(wv)
                }
            }
            NSApp.setActivationPolicy(.accessory)
            startDockTracking()
            lastDockFrame = .zero
            syncDockPosition(reorder: true)
            applyCurrentFitZoom()
            writeDockState("docked")
        } else {
            stopDockTracking()
            dockWindow?.orderOut(nil)
            if let root = floatingRoot {
                if wv.superview !== root {
                    wv.removeFromSuperview()
                    let b = root.bounds
                    wv.frame = NSRect(x: 0, y: 0, width: b.width, height: max(100, b.height - toolbarHeight))
                    wv.autoresizingMask = [.width, .height]
                    root.addSubview(wv)
                }
            }
            dockBtn?.isHidden = (dockSpec == nil)
            NSApp.setActivationPolicy(.regular)
            applyCurrentFitZoom()
            writeDockState("floating")
        }
    }

    private func handleDockRequest(_ obj: [String: Any]) {
        if let sf = obj["dockStateFile"] as? String, !sf.isEmpty {
            dockStateFile = sf
        }
        if let action = obj["action"] as? String {
            switch action {
            case "hide":
                hideForReuse(reportClosed: false)
                return
            case "close":
                hideForReuse(reportClosed: true)
                return
            case "reload":
                reloadPage()
                return
            case "back":
                goBack()
                return
            case "forward":
                goForward()
                return
            case "source":
                if !showingSource { toggleSource() }
                return
            case "preview":
                if showingSource { toggleSource() }
                return
            case "toggleSource":
                toggleSource()
                return
            case "toggleFit":
                dockAutoFit.toggle()
                if dockAutoFit && fitRefW <= 0 {
                    measureAndApplyFitZoom()
                } else {
                    applyCurrentFitZoom()
                }
                return
            case "folder":
                revealInFolder()
                return
            case "browser":
                openInBrowser()
                return
            case "float":
                if !isHiddenIdle {
                    attachWebView(docked: false)
                    presentWindow(forceFocus: true)
                }
                return
            case "dock":
                if !isHiddenIdle, dockSpec != nil {
                    dockSpec?.visible = true
                    attachWebView(docked: true)
                    syncDockPosition(reorder: true)
                }
                return
            default:
                break
            }
        }
        // Live geometry / visibility update from Herdr right sidebar
        var spec = dockSpec ?? DockSpec(width: 500, height: 700, rightInset: 8, bottomInset: 8, visible: true, cornerRadius: 11)
        if let w = (obj["width"] as? NSNumber)?.doubleValue, w >= 120 { spec.width = CGFloat(w) }
        if let h = (obj["height"] as? NSNumber)?.doubleValue, h >= 120 { spec.height = CGFloat(h) }
        if let r = (obj["rightInset"] as? NSNumber)?.doubleValue, r >= 0 { spec.rightInset = CGFloat(r) }
        if let b = (obj["bottomInset"] as? NSNumber)?.doubleValue, b >= 0 { spec.bottomInset = CGFloat(b) }
        if let cr = (obj["cornerRadius"] as? NSNumber)?.doubleValue, cr >= 0 { spec.cornerRadius = CGFloat(cr) }
        if let v = obj["visible"] as? Bool { spec.visible = v }
        dockSpec = spec
        dockBtn?.isHidden = false
        if isDocked && !isHiddenIdle {
            if spec.visible {
                startDockTracking()
                syncDockPosition(reorder: true)
            } else {
                stopDockTracking()
                dockWindow?.orderOut(nil)
                if server.isVideoMode {
                    webView?.evaluateJavaScript("var v=document.getElementById('v');if(v&&!v.paused)v.pause();", completionHandler: nil)
                }
            }
        }
    }

    private func updateToolbarForMode() {
        let isLive = server.isLiveUrl
        let isVideo = server.isVideoMode
        backBtn?.isHidden = isVideo
        fwdBtn?.isHidden = isVideo
        zoomOutBtn?.isHidden = isVideo
        zoomLabel?.isHidden = isVideo
        zoomInBtn?.isHidden = isVideo
        sourceBtn?.isHidden = isLive || isVideo
        folderBtn?.isHidden = isLive
        browserBtn?.title = isVideo ? "Open App ↗" : "Browser ↗"
        browserBtn?.toolTip = isVideo ? "Open video in default app (QuickTime / IINA / VLC)" : "Open live page in system browser"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let fUrl = server.activeFileUrl {
            guard FileManager.default.isReadableFile(atPath: fUrl.path) else {
                fail("File is not readable: \(fUrl.path)")
            }
        }
        guard server.start() else {
            fail("Failed to start local HTTP server")
        }
        // Prevent macOS App Nap from throttling our localhost HTTP & warm WebView when hidden.
        activityToken = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Serve herdr-preview local HTTP and warm WKWebView"
        )
        replacePreviousWindowIfNeeded()
        writeControlInfo()
        server.onOpenRequest = { [weak self] common, title, dock, sf in
            DispatchQueue.main.async {
                self?.openNewDocument(common: common, title: title, dock: dock, dockStateFile: sf)
            }
        }
        server.onDockRequest = { [weak self] obj in
            DispatchQueue.main.async {
                self?.handleDockRequest(obj)
            }
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.isDocked, !self.isHiddenIdle else { return }
            self.syncDockPosition(reorder: true)
        }
        setupMenu()

        let winW: CGFloat = 1120
        let winH: CGFloat = 760
        let barH: CGFloat = toolbarHeight
        let win = PreviewWindow(
            contentRect: NSRect(x: 0, y: 0, width: winW, height: winH),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        let displayTitle = customTitle ?? server.activeFileUrl?.lastPathComponent ?? server.entryURL.absoluteString
        win.title = displayTitle
        win.center()
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.minSize = NSSize(width: 480, height: 320)
        win.level = alwaysOnTop ? .floating : .normal
        win.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]

        let root = NSView(frame: NSRect(x: 0, y: 0, width: winW, height: winH))
        root.autoresizingMask = [.width, .height]

        // Top toolbar (for floating mode)
        let toolbar = NSVisualEffectView(frame: NSRect(x: 0, y: winH - barH, width: winW, height: barH))
        toolbar.material = .titlebar
        toolbar.blendingMode = .withinWindow
        toolbar.state = .active
        toolbar.autoresizingMask = [.width, .minYMargin]

        let sep = NSBox(frame: NSRect(x: 0, y: 0, width: winW, height: 1))
        sep.boxType = .separator
        sep.autoresizingMask = [.width]
        toolbar.addSubview(sep)

        let stack = NSStackView(frame: NSRect(x: 10, y: 4, width: winW - 20, height: barH - 8))
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 6
        stack.autoresizingMask = [.width]

        let backBtn = makeButton("←", tip: "Back", action: #selector(goBack))
        self.backBtn = backBtn
        let fwdBtn = makeButton("→", tip: "Forward", action: #selector(goForward))
        self.fwdBtn = fwdBtn
        let reloadBtn = makeButton("↻", tip: "Reload (⌘R)", action: #selector(reloadPage))

        let label = NSTextField(labelWithString: displayTitle)
        label.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        label.textColor = .secondaryLabelColor
        label.lineBreakMode = .byTruncatingMiddle
        label.setContentHuggingPriority(.defaultLow, for: .horizontal)
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        self.titleLabel = label

        let zoomOutBtn = makeButton("−", tip: "Zoom out (⌘-)", action: #selector(zoomOut))
        self.zoomOutBtn = zoomOutBtn
        let zoomText = NSTextField(labelWithString: "100%")
        zoomText.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        zoomText.textColor = .secondaryLabelColor
        zoomText.alignment = .center
        self.zoomLabel = zoomText
        let zoomInBtn = makeButton("+", tip: "Zoom in (⌘+)", action: #selector(zoomIn))
        self.zoomInBtn = zoomInBtn

        let dockBtn = makeButton("Dock ⇤", tip: "Dock back into Herdr right sidebar", action: #selector(snapToDock))
        dockBtn.isHidden = (dockSpec == nil)
        self.dockBtn = dockBtn
        let pinBtn = makeButton("Pin", tip: "Keep window on top (pinned)", action: #selector(toggleAlwaysOnTop))
        pinBtn.setButtonType(.pushOnPushOff)
        pinBtn.state = alwaysOnTop ? .on : .off
        self.pinBtn = pinBtn
        let srcBtn = makeButton("Source", tip: "Toggle HTML source view", action: #selector(toggleSource))
        self.sourceBtn = srcBtn
        let folderBtn = makeButton("Folder", tip: "Open containing folder in Finder (⇧⌘R)", action: #selector(revealInFolder))
        self.folderBtn = folderBtn
        let browserBtn = makeButton("Browser ↗", tip: "Open live page in system browser", action: #selector(openInBrowser))
        self.browserBtn = browserBtn
        updateToolbarForMode()

        for v in [backBtn, fwdBtn, reloadBtn, label, zoomOutBtn, zoomText, zoomInBtn, dockBtn, pinBtn, srcBtn, folderBtn, browserBtn] {
            stack.addArrangedSubview(v)
        }
        toolbar.addSubview(stack)
        root.addSubview(toolbar)
        win.contentView = root
        self.floatingWindow = win
        self.floatingRoot = root

        // Borderless docked right-sidebar window (sits flush inside Herdr's right panel)
        let dWin = PreviewWindow(
            contentRect: NSRect(x: 0, y: 0, width: dockSpec?.width ?? 520, height: dockSpec?.height ?? 720),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        dWin.delegate = self
        dWin.isReleasedWhenClosed = false
        dWin.hasShadow = false
        dWin.isOpaque = false
        dWin.backgroundColor = .clear
        dWin.level = .floating
        dWin.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

        let dRoot = NSView(frame: NSRect(x: 0, y: 0, width: dockSpec?.width ?? 520, height: dockSpec?.height ?? 720))
        dRoot.autoresizingMask = [.width, .height]
        dRoot.wantsLayer = true
        dWin.contentView = dRoot
        self.dockWindow = dWin
        self.dockRoot = dRoot

        // Shared WebView (re-parented cleanly between Docked & Floating with zero reload!)
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: winW, height: winH - barH), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.allowsMagnification = true
        wv.allowsBackForwardNavigationGestures = true
        wv.navigationDelegate = self
        wv.uiDelegate = self
        self.webView = wv

        attachWebView(docked: isDocked)

        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53 { // Escape
                self?.closeOrHide()
                return nil
            }
            if event.modifierFlags.contains(.command) {
                switch (event.charactersIgnoringModifiers ?? "").lowercased() {
                case "w":
                    self?.closeOrHide()
                    return nil
                case "=", "+":
                    self?.zoomIn()
                    return nil
                case "-":
                    self?.zoomOut()
                    return nil
                case "0":
                    self?.zoomReset()
                    return nil
                case "r":
                    if event.modifierFlags.contains(.shift) {
                        self?.revealInFolder()
                    } else {
                        self?.reloadPage()
                    }
                    return nil
                default:
                    break
                }
            }
            return event
        }

        // Load before showing window (present quickly after commit or 0.9s cap so slow fonts never block).
        wv.load(URLRequest(url: server.entryURL))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in
            self?.presentWindow()
        }
    }

    private func openNewDocument(common: CommonOpts, title: String?, dock: DockSpec?, dockStateFile sf: String?) {
        cancelIdleExit()
        isHiddenIdle = false
        if let sf = sf, !sf.isEmpty { self.dockStateFile = sf }
        if let d = dock {
            self.dockSpec = d
            self.isDocked = true
        } else {
            self.isDocked = false
        }
        server.reconfigure(common: common)
        customTitle = title
        showingSource = false
        dockAutoFit = true
        fitRefW = 0
        fitRefH = 0
        fitMeasureGen += 1
        sourceBtn?.title = "Source"
        updateToolbarForMode()
        let displayTitle = title ?? server.activeFileUrl?.lastPathComponent ?? server.entryURL.absoluteString
        floatingWindow?.title = displayTitle
        floatingWindow?.level = alwaysOnTop ? .floating : .normal
        titleLabel?.stringValue = displayTitle
        webView?.pageZoom = 1.0
        zoomLabel?.stringValue = "100%"
        attachWebView(docked: isDocked)
        webView?.load(URLRequest(url: server.entryURL))
        presentWindow(forceFocus: !isDocked)
    }

    @objc private func snapToDock() {
        guard dockSpec != nil else { return }
        dockSpec?.visible = true
        attachWebView(docked: true)
        syncDockPosition(reorder: true)
    }

    @objc private func closeOrHide() {
        if controlFile != nil {
            hideForReuse(reportClosed: true)
        } else {
            window?.close()
        }
    }

    @objc private func toggleAlwaysOnTop() {
        alwaysOnTop.toggle()
        floatingWindow?.level = alwaysOnTop ? .floating : .normal
        pinBtn?.state = alwaysOnTop ? .on : .off
        pinBtn?.toolTip = alwaysOnTop ? "Keep window on top (pinned)" : "Float window on top"
    }

    private func hideForReuse(reportClosed: Bool = false) {
        isHiddenIdle = true
        stopDockTracking()
        floatingWindow?.orderOut(nil)
        dockWindow?.orderOut(nil)
        webView?.stopLoading()
        webView?.loadHTMLString("", baseURL: nil)
        NSApp.setActivationPolicy(.accessory)
        if reportClosed { writeDockState("closed") }
        scheduleIdleExit()
    }

    private func makeButton(_ title: String, tip: String, action: Selector) -> NSButton {
        let b = NSButton(title: title, target: self, action: action)
        b.bezelStyle = .recessed
        b.controlSize = .small
        b.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        b.toolTip = tip
        b.isBordered = true
        b.setContentHuggingPriority(.required, for: .horizontal)
        return b
    }

    private func activateApp() {
        if #available(macOS 14.0, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private func focusWebView() {
        guard !isHiddenIdle, let win = window, let wv = webView else { return }
        if isDocked {
            syncDockPosition(reorder: true)
        } else {
            win.level = alwaysOnTop ? .floating : .normal
            win.orderFrontRegardless()
        }
        win.makeKeyAndOrderFront(nil)
        win.makeFirstResponder(wv)
        wv.evaluateJavaScript("window.focus();", completionHandler: nil)
    }

    private func presentWindow(forceFocus: Bool = false) {
        guard !isHiddenIdle else { return }
        if isDocked {
            syncDockPosition(reorder: true)
            if forceFocus {
                activateApp()
                focusWebView()
            }
            signalReadyIfNeeded()
            return
        }
        guard let win = floatingWindow else { return }
        let wasHidden = !win.isVisible
        if wasHidden || forceFocus {
            if NSApp.activationPolicy() != .regular {
                NSApp.setActivationPolicy(.regular)
            }
            activateApp()
            focusWebView()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
                guard let self = self, !self.isHiddenIdle, !self.isDocked else { return }
                self.activateApp()
                self.focusWebView()
            }
        }
        signalReadyIfNeeded()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !isHiddenIdle {
            presentWindow(forceFocus: !isDocked)
        }
        return true
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard !isHiddenIdle else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
            self?.presentWindow()
        }
    }

    private func currentWebViewportSize() -> CGSize {
        if isDocked, let spec = dockSpec, spec.width >= 120, spec.height >= 120 {
            return CGSize(width: spec.width, height: spec.height)
        }
        if let wv = webView, wv.bounds.width >= 120, wv.bounds.height >= 120 {
            return wv.bounds.size
        }
        return CGSize(width: 1120, height: 722)
    }

    private func applyCurrentFitZoom() {
        guard let wv = webView else { return }
        if server.isVideoMode || showingSource || !dockAutoFit || (!isDocked && fitRefW <= 0) {
            if !server.isVideoMode && !isDocked && !showingSource {
                // In floating mode, keep user's manual zoom unless auto-fit shrinks an oversized fixed canvas.
                if dockAutoFit && fitRefW > 0 {
                    let vp = currentWebViewportSize()
                    var scale = vp.width / fitRefW
                    if fitRefH > 0 { scale = min(scale, vp.height / fitRefH) }
                    let target = min(1.0, max(0.2, scale))
                    wv.pageZoom = target
                    zoomLabel?.stringValue = "\(Int(round(target * 100)))%"
                    return
                }
            }
            wv.pageZoom = 1.0
            zoomLabel?.stringValue = "100%"
            return
        }
        guard fitRefW > 0 else {
            wv.pageZoom = 1.0
            zoomLabel?.stringValue = "100%"
            return
        }
        let vp = currentWebViewportSize()
        var scale = vp.width / fitRefW
        if fitRefH > 0 {
            scale = min(scale, vp.height / fitRefH)
        }
        let target = min(1.0, max(0.2, scale))
        wv.pageZoom = target
        zoomLabel?.stringValue = "\(Int(round(target * 100)))%"
    }

    private func measureAndApplyFitZoom() {
        guard !isHiddenIdle, !showingSource, !server.isVideoMode, let wv = webView else { return }
        let gen = fitMeasureGen
        let prevZoom = wv.pageZoom
        if abs(prevZoom - 1.0) > 0.001 {
            wv.pageZoom = 1.0
        }
        let js = """
        (function() {
          var dpr = window.devicePixelRatio || 1;
          var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
          var doc = document.documentElement, body = document.body;
          var scrollW = Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0);
          var scrollH = Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0);
          var dSt = doc ? getComputedStyle(doc) : null;
          var bSt = body ? getComputedStyle(body) : null;
          var overflowHidden = (dSt && dSt.overflow === 'hidden') || (bSt && bSt.overflow === 'hidden');
          var refW = 0, refH = 0;
          var canvases = document.querySelectorAll('canvas');
          var bestArea = 0;
          for (var i = 0; i < canvases.length; i++) {
            var c = canvases[i];
            var cw = c.width || 0, ch = c.height || 0;
            var r = c.getBoundingClientRect();
            var area = Math.max(cw * ch, r.width * r.height);
            if (area > bestArea && cw > 0 && ch > 0) {
              bestArea = area;
              var p = c.parentElement;
              var pMaxW = 0, pMaxH = 0;
              while (p && p !== body && p !== doc) {
                var ps = getComputedStyle(p);
                var mw = parseFloat(ps.maxWidth), mh = parseFloat(ps.maxHeight);
                if (isFinite(mw) && mw > 0 && (!pMaxW || mw < pMaxW)) pMaxW = mw;
                if (isFinite(mh) && mh > 0 && (!pMaxH || mh < pMaxH)) pMaxH = mh;
                p = p.parentElement;
              }
              if (pMaxW >= 200 && pMaxH >= 120) {
                refW = pMaxW;
                refH = pMaxH;
              } else {
                var isDprScaled = Math.abs(cw - r.width * dpr) <= 4 && Math.abs(ch - r.height * dpr) <= 4;
                if (!isDprScaled && cw >= 200 && ch >= 120) {
                  refW = cw;
                  refH = ch;
                }
              }
            }
          }
          if (refW <= 0 && scrollW > vw + 4) {
            refW = scrollW;
            refH = overflowHidden && scrollH > vh + 4 ? scrollH : 0;
          }
          return [refW, refH];
        })()
        """
        wv.evaluateJavaScript(js) { [weak self] result, _ in
            guard let self = self, !self.isHiddenIdle, gen == self.fitMeasureGen else { return }
            if let arr = result as? [NSNumber], arr.count >= 2 {
                let rw = CGFloat(truncating: arr[0])
                let rh = CGFloat(truncating: arr[1])
                if rw > 0 {
                    self.fitRefW = rw
                    self.fitRefH = rh
                }
            }
            self.applyCurrentFitZoom()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !isHiddenIdle else { return }
        if !showingSource && !server.isVideoMode, let pageTitle = webView.title, !pageTitle.isEmpty {
            let suffix = customTitle ?? server.activeFileUrl?.lastPathComponent ?? server.entryURL.absoluteString
            let full = pageTitle == suffix ? pageTitle : "\(pageTitle) — \(suffix)"
            floatingWindow?.title = full
            titleLabel?.stringValue = full
        }
        presentWindow(forceFocus: !isDocked)
        if !showingSource && !server.isVideoMode {
            measureAndApplyFitZoom()
            let gen = fitMeasureGen
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self = self, !self.isHiddenIdle, gen == self.fitMeasureGen, self.fitRefW <= 0 else { return }
                self.measureAndApplyFitZoom()
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        presentWindow()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        presentWindow()
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.host == "127.0.0.1" && url.port == Int(server.port) {
                webView.load(navigationAction.request)
            } else {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    @objc private func goBack() { webView?.goBack() }
    @objc private func goForward() { webView?.goForward() }
    @objc private func reloadPage() { webView?.reload() }

    @objc private func zoomIn() {
        guard let wv = webView else { return }
        dockAutoFit = false
        wv.pageZoom = min(4.0, wv.pageZoom + 0.15)
        zoomLabel?.stringValue = "\(Int(round(wv.pageZoom * 100)))%"
    }

    @objc private func zoomOut() {
        guard let wv = webView else { return }
        dockAutoFit = false
        wv.pageZoom = max(0.3, wv.pageZoom - 0.15)
        zoomLabel?.stringValue = "\(Int(round(wv.pageZoom * 100)))%"
    }

    @objc private func zoomReset() {
        guard let wv = webView else { return }
        dockAutoFit = false
        wv.pageZoom = 1.0
        zoomLabel?.stringValue = "100%"
    }

    @objc private func toggleSource() {
        guard !server.isLiveUrl, !server.isVideoMode, let wv = webView else { return }
        showingSource.toggle()
        sourceBtn?.title = showingSource ? "Preview" : "Source"
        if showingSource {
            wv.pageZoom = 1.0
            zoomLabel?.stringValue = "100%"
            wv.load(URLRequest(url: URL(string: "http://127.0.0.1:\(server.port)/__herdr_source__")!))
        } else {
            wv.load(URLRequest(url: server.entryURL))
        }
    }

    @objc private func revealInFolder() {
        guard let target = server.activeFileUrl else { return }
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }

    @objc private func openInBrowser() {
        if server.isVideoMode, let vUrl = server.videoUrl {
            NSWorkspace.shared.open(vUrl)
            return
        }
        NSWorkspace.shared.open(webView?.url ?? server.entryURL)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func windowDidResize(_ notification: Notification) {
        if !isDocked && !isHiddenIdle && dockAutoFit && fitRefW > 0 {
            applyCurrentFitZoom()
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if !isHiddenIdle, let wv = webView, window?.firstResponder !== wv {
            window?.makeFirstResponder(wv)
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if controlFile != nil {
            hideForReuse(reportClosed: true)
            return false
        }
        return true
    }

    func windowWillClose(_ notification: Notification) {
        removeControlInfo()
        server.stop()
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        removeControlInfo()
        server.stop()
    }

    private func setupMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        let closeItem = NSMenuItem(title: "Close Window", action: #selector(closeOrHide), keyEquivalent: "w")
        closeItem.target = self
        appMenu.addItem(closeItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit Preview", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }
}

private let mode = parseArgs()
private let app = NSApplication.shared
private var activeDelegate: NSApplicationDelegate?
switch mode {
case let .snapshot(common, outPng, width, maxHeight):
    app.setActivationPolicy(.prohibited)
    let delegate = SnapshotController(common: common, outPng: outPng, width: width, maxHeight: maxHeight)
    activeDelegate = delegate
    app.delegate = delegate
    app.run()
case let .window(common, title, readyFile, pidFile, controlFile, dock, dockStateFile):
    app.setActivationPolicy(dock != nil ? .accessory : .regular)
    let delegate = InteractiveController(common: common, title: title, readyFile: readyFile, pidFile: pidFile, controlFile: controlFile, dock: dock, dockStateFile: dockStateFile)
    activeDelegate = delegate
    app.delegate = delegate
    app.run()
}
