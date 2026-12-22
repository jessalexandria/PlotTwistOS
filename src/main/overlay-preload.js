/* overlay guests only (remote pages the renderer hosts as webviews
   over the shell's windows): keep video fullscreen inside the
   webview. a guest's native requestFullscreen expands the guest to
   the whole app window and drives the app itself in and out of
   fullscreen, and there is no api to constrain it to the webview
   rect, so the page gets a shim instead: the element expands to
   fill the webview viewport only, fullscreenchange fires as
   usual, exit and escape restore it, the app window is never
   touched. the shim is injected into the page's own world (a
   preload's assignments do not reach page scripts) and this
   preload runs in every frame of the guest, so players living
   in subframes (embeds) are covered too. */
(function(){
    function ptFsShim(){
        if (window.__ptFsShim) return;
        window.__ptFsShim = true;
        var cur = null, prevStyle = null;
        function setFsEl(el){
            try { Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: function(){ return cur; } }); } catch (e) {}
            try { Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, get: function(){ return cur; } }); } catch (e) {}
        }
        function fire(){
            document.dispatchEvent(new Event('fullscreenchange'));
            document.dispatchEvent(new Event('webkitfullscreenchange'));
        }
        function enter(el){
            if (cur === el) return Promise.resolve();
            if (cur) exitFs(true);
            cur = el; prevStyle = el.getAttribute('style');
            el.style.setProperty('position', 'fixed', 'important');
            el.style.setProperty('inset', '0', 'important');
            el.style.setProperty('width', '100%', 'important');
            el.style.setProperty('height', '100%', 'important');
            el.style.setProperty('max-width', 'none', 'important');
            el.style.setProperty('max-height', 'none', 'important');
            el.style.setProperty('margin', '0', 'important');
            el.style.setProperty('z-index', '2147483647', 'important');
            el.style.setProperty('background', '#000', 'important');
            setFsEl(el); fire();
            return Promise.resolve();
        }
        function exitFs(silent){
            if (!cur) return Promise.resolve();
            var el = cur; cur = null;
            if (prevStyle === null) el.removeAttribute('style'); else el.setAttribute('style', prevStyle);
            prevStyle = null; setFsEl(null);
            if (!silent) fire();
            return Promise.resolve();
        }
        Element.prototype.requestFullscreen = function(){ return enter(this); };
        Element.prototype.webkitRequestFullscreen = function(){ enter(this); };
        Element.prototype.webkitRequestFullScreen = Element.prototype.webkitRequestFullscreen;
        if (window.HTMLVideoElement) HTMLVideoElement.prototype.webkitEnterFullscreen = function(){ enter(this); };
        document.exitFullscreen = function(){ return exitFs(false); };
        document.webkitExitFullscreen = function(){ exitFs(false); };
        document.webkitCancelFullScreen = document.webkitExitFullscreen;
        try { Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: function(){ return true; } }); } catch (e) {}
        try { Object.defineProperty(document, 'webkitFullscreenEnabled', { configurable: true, get: function(){ return true; } }); } catch (e) {}
        document.addEventListener('keydown', function(e){ if (e.key === 'Escape' && cur) exitFs(false); }, true);
        setFsEl(null);
    }
    try {
        var s = document.createElement('script');
        s.textContent = '(' + ptFsShim.toString() + ')();';
        (document.documentElement || document).appendChild(s);
        s.remove();
    } catch (e) {
        try { ptFsShim(); } catch (e2) {}
    }
})();
