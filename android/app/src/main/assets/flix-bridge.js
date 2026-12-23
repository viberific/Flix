;(function (w) {
  // The Android app's bridges, where its WebView hands them only to the main frame of the Flix server
  // (WebViewCompat.addWebMessageListener, see android/.../PageBridge.java): there the app gives the page a message port
  // per bridge (__FlixNativePort, ...) instead of an object, and this turns each port back into the object the page
  // calls (window.FlixNative.load(...), ...). The app injects it before the page's own scripts, and nativevideo.js runs
  // the same code again for an app that cannot inject it; either way a bridge that is already there is left alone. Only
  // caps() answers: the app sends its answer once, and caps() is null until it has come.
  var api = { FlixNative: ['load', 'play', 'pause', 'seek', 'stop'], FlixMedia: ['ready', 'state', 'end'], FlixCar: ['immersive'] }
  Object.keys(api).forEach(function (name) {
    var port = w['__' + name + 'Port']
    if (!port || w[name]) return
    var send = function (m, a) { try { port.postMessage(JSON.stringify({ m: m, a: a })) } catch (e) { /* the app is going */ } }
    var o = {}
    api[name].forEach(function (m) { o[m] = function () { send(m, Array.prototype.slice.call(arguments)) } })
    if (name === 'FlixNative') {
      var waiting = []
      o.caps = function () { return typeof w.__flixCaps === 'string' ? w.__flixCaps : null }
      o.whenCaps = function (f) { if (o.caps() !== null) f(); else waiting.push(f) }
      port.addEventListener('message', function (e) {
        var r
        try { r = JSON.parse(e.data) } catch (x) { return }
        if (!r || r.m !== 'caps' || typeof r.r !== 'string') return
        w.__flixCaps = r.r
        waiting.splice(0).forEach(function (f) { try { f() } catch (x) { /* one waiter must not stop the rest */ } })
      })
      if (o.caps() === null) send('caps', [])
    }
    w[name] = o
  })
})(window)
