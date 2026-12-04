// Media gallery and fullscreen viewer.
//
// Rows of the listing that point to images, videos or audio files carry a
// `data-media` attribute (set by the server based on the file extension).
// This script:
//  - adds a "Gallery" view mode that shows those files as a thumbnail grid,
//  - opens media files in a fullscreen viewer instead of navigating away,
//  - lets the user flip through the opened files back and forth
//    (click zones, arrow keys, swipe), keeping the position in the URL hash so
//    the browser "Back" button closes the viewer and links can be shared,
//  - zooms images to fit the screen, fit the width or to 100% (Z key),
//  - has a manga mode (M key): all images of the folder as one vertical strip
//    that is scrolled continuously; only pages near the current one keep
//    their images, so long chapters don't exhaust memory.
(function () {
    'use strict';

    const VIEW_STORAGE_KEY = 'miniserve-view';
    const HASH_PREFIX = '#view=';

    const rows = Array.from(document.querySelectorAll('tr[data-media]'));
    const items = rows
        .map(function (row) {
            const link = row.querySelector('td p a[href]');
            if (!link) return null;
            const url = new URL(link.getAttribute('href'), location.href);
            const segments = url.pathname.split('/').filter(Boolean);
            let name = segments.length ? segments[segments.length - 1] : link.textContent;
            try { name = decodeURIComponent(name); } catch (e) { /* keep encoded name */ }
            return { kind: row.dataset.media, href: url.href, name: name, link: link };
        })
        .filter(Boolean);

    if (items.length === 0) return;

    const listing = document.querySelector('.container > table');
    const gallery = document.getElementById('gallery');
    const viewer = document.getElementById('media-viewer');
    const stage = document.getElementById('media-viewer-stage');
    const titleEl = document.getElementById('media-viewer-title');
    const counterEl = document.getElementById('media-viewer-counter');
    const openEl = document.getElementById('media-viewer-open');
    const downloadEl = document.getElementById('media-viewer-download');
    const closeBtn = document.getElementById('media-viewer-close');

    let current = -1;
    let returnFocus = null;

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    function storageGet(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }

    function storageSet(key, value) {
        try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }

    function isPlainLeftClick(event) {
        return event.button === 0 && !event.ctrlKey && !event.metaKey
            && !event.shiftKey && !event.altKey;
    }

    function hashFor(index) {
        return HASH_PREFIX + encodeURIComponent(items[index].name);
    }

    function indexFromHash() {
        if (!location.hash.startsWith(HASH_PREFIX)) return -1;
        let name = location.hash.slice(HASH_PREFIX.length);
        try { name = decodeURIComponent(name); } catch (e) { return -1; }
        return items.findIndex(function (item) { return item.name === name; });
    }

    function urlWithoutHash() {
        return location.pathname + location.search;
    }

    function el(tag, attrs, text) {
        const node = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (key) {
                if (key in node && typeof attrs[key] !== 'string') {
                    node[key] = attrs[key];
                } else {
                    node.setAttribute(key, attrs[key]);
                }
            });
        }
        if (text !== undefined) node.textContent = text;
        return node;
    }

    // ---------------------------------------------------------------------
    // Gallery (thumbnail grid)
    // ---------------------------------------------------------------------

    function buildGallery() {
        if (!gallery || gallery.childElementCount) return;

        items.forEach(function (item, index) {
            const tile = el('a', { 'class': 'gallery-item', href: item.href, title: item.name });
            tile.dataset.kind = item.kind;

            const thumb = el('div', { 'class': 'gallery-thumb' });
            if (item.kind === 'image') {
                const img = el('img', { alt: item.name, loading: 'lazy', decoding: 'async' });
                img.src = item.href;
                img.addEventListener('error', function () {
                    thumb.classList.add('broken');
                    img.remove();
                });
                thumb.appendChild(img);
            } else if (item.kind === 'video') {
                const video = el('video', { preload: 'metadata', muted: true, playsInline: true });
                // Seek a little so browsers render an actual frame as the poster
                video.src = item.href + '#t=0.1';
                thumb.appendChild(video);
                thumb.appendChild(el('span', { 'class': 'gallery-badge' }, '▶'));
            } else {
                thumb.appendChild(el('span', { 'class': 'gallery-icon' }, '♪'));
            }

            tile.appendChild(thumb);
            tile.appendChild(el('span', { 'class': 'gallery-name' }, item.name));
            tile.addEventListener('click', function (event) {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                openViewer(index, true);
            });
            gallery.appendChild(tile);
        });
    }

    function setViewMode(mode) {
        const isGallery = mode === 'gallery';
        if (isGallery) buildGallery();
        if (listing) listing.hidden = isGallery;
        if (gallery) gallery.hidden = !isGallery;
        document.querySelectorAll('.tool[data-tool="view"] button[data-view]').forEach(function (button) {
            button.setAttribute('aria-pressed', String(button.dataset.view === mode));
        });
        storageSet(VIEW_STORAGE_KEY, mode);
    }

    document.querySelectorAll('.tool[data-tool="view"] button[data-view]').forEach(function (button) {
        button.addEventListener('click', function () { setViewMode(button.dataset.view); });
    });

    if (storageGet(VIEW_STORAGE_KEY) === 'gallery') setViewMode('gallery');

    // ---------------------------------------------------------------------
    // Fullscreen viewer
    // ---------------------------------------------------------------------

    const ZOOM_STORAGE_KEY = 'miniserve-zoom';
    const MANGA_STORAGE_KEY = 'miniserve-manga';
    const ZOOM_MODES = ['fit', 'width', 'original'];
    // Manga mode keeps images only for the pages around the current one:
    // the next ones are preloaded, the ones left behind are dropped to free memory.
    const STRIP_BEHIND = 1;
    const STRIP_AHEAD = 2;
    const STAGE_TITLE = 'Left: previous · Middle: close · Right: next';
    const STRIP_TITLE = 'Left: scroll up · Middle: close · Right: scroll down';
    // Browsers with scroll anchoring keep the position themselves when a page
    // above the viewport changes its height.
    const SCROLL_ANCHORING = !!(window.CSS && CSS.supports && CSS.supports('overflow-anchor', 'auto'));

    const images = items.filter(function (item) { return item.kind === 'image'; });
    items.forEach(function (item, index) { item.index = index; });
    images.forEach(function (item, page) { item.page = page; });

    const zoomButtons = Array.from(viewer.querySelectorAll('.viewer-zoom button[data-zoom]'));
    const mangaBtn = document.getElementById('media-viewer-manga');

    let zoom = ZOOM_MODES.indexOf(storageGet(ZOOM_STORAGE_KEY)) >= 0 ? storageGet(ZOOM_STORAGE_KEY) : 'fit';
    let manga = storageGet(MANGA_STORAGE_KEY) === 'on';
    // Manga strip state: { pages: [div], page: current page, target: page being scrolled to }
    let strip = null;
    // Size guess for pages that were never loaded: the last loaded page
    let defaultRatio = 0.7;

    function updateControls() {
        stage.dataset.zoom = zoom;
        zoomButtons.forEach(function (button) {
            button.setAttribute('aria-pressed', String(button.dataset.zoom === zoom));
        });
        if (mangaBtn) {
            mangaBtn.hidden = images.length < 2;
            mangaBtn.setAttribute('aria-pressed', String(manga));
        }
    }

    function stopMedia() {
        stage.querySelectorAll('video, audio').forEach(function (media) {
            media.pause();
            media.removeAttribute('src');
            media.load();
        });
    }

    function showError(item) {
        stage.replaceChildren(
            el('div', { 'class': 'viewer-error' }, 'This file cannot be displayed by your browser.')
        );
        const link = el('a', { href: item.href, download: '' }, 'Download ' + item.name);
        stage.firstChild.appendChild(el('br'));
        stage.firstChild.appendChild(link);
    }

    function preloadNeighbours(index) {
        [index - 1, index + 1].forEach(function (i) {
            const item = items[(i + items.length) % items.length];
            if (item.kind === 'image') {
                const img = new Image();
                img.decoding = 'async';
                img.src = item.href;
            }
        });
    }

    function updateHeader(index) {
        const item = items[index];
        titleEl.textContent = item.name;
        counterEl.textContent = (index + 1) + ' / ' + items.length;
        openEl.href = item.href;
        downloadEl.href = item.href;
        downloadEl.setAttribute('download', item.name);
        viewer.classList.toggle('single', items.length < 2);
        viewer.classList.toggle('is-image', item.kind === 'image');
    }

    function useStrip(item) {
        return manga && item.kind === 'image' && images.length > 1;
    }

    function render(index) {
        const item = items[index];
        updateHeader(index);

        if (useStrip(item)) {
            showStrip(item.page);
            return;
        }
        destroyStrip();

        stopMedia();
        stage.classList.add('loading');

        let media;
        if (item.kind === 'image') {
            media = el('img', { alt: item.name, decoding: 'async' });
            media.addEventListener('load', function () { stage.classList.remove('loading'); });
        } else if (item.kind === 'video') {
            media = el('video', { controls: true, autoplay: true, playsInline: true, preload: 'auto' });
            media.addEventListener('loadeddata', function () { stage.classList.remove('loading'); });
        } else {
            media = el('div', { 'class': 'viewer-audio' });
            media.appendChild(el('span', { 'class': 'gallery-icon' }, '♪'));
            const audio = el('audio', { controls: true, autoplay: true, preload: 'auto' });
            audio.addEventListener('error', function () { showError(item); });
            audio.src = item.href;
            media.appendChild(audio);
            stage.classList.remove('loading');
        }
        if (item.kind !== 'audio') {
            media.addEventListener('error', function () {
                stage.classList.remove('loading');
                showError(item);
            });
            media.src = item.href;
        }
        stage.replaceChildren(media);
        stage.scrollTo(0, 0);

        preloadNeighbours(index);
    }

    // ---------------------------------------------------------------------
    // Manga mode: images as one continuous vertical strip
    // ---------------------------------------------------------------------

    function sizePage(page, item) {
        const ratio = item.width ? item.width / item.height : defaultRatio;
        page.style.setProperty('--r', String(ratio));
        page.style.setProperty('--w', item.width ? item.width + 'px' : '100%');
    }

    function buildStrip() {
        stopMedia();
        stage.classList.remove('loading');
        stage.classList.add('manga');
        stage.title = STRIP_TITLE;
        const pages = images.map(function (item, k) {
            const page = el('div', { 'class': 'manga-page' });
            page.dataset.label = (k + 1) + ' / ' + images.length;
            sizePage(page, item);
            return page;
        });
        stage.replaceChildren.apply(stage, pages);
        strip = { pages: pages, page: -1, target: -1 };
    }

    function destroyStrip() {
        if (!strip) return;
        strip = null;
        stage.classList.remove('manga');
        stage.title = STAGE_TITLE;
        stage.replaceChildren();
    }

    function showStrip(page) {
        if (!strip) buildStrip();
        strip.target = -1;
        stage.scrollTo({ top: strip.pages[page].offsetTop, behavior: 'auto' });
        setStripPage(page);
    }

    // A page changed its height after its image loaded
    function resizePage(page, item) {
        const before = page.offsetHeight;
        const above = page.offsetTop + before <= stage.scrollTop;
        sizePage(page, item);
        if (above && !SCROLL_ANCHORING) stage.scrollTop += page.offsetHeight - before;
    }

    function loadPage(k) {
        const page = strip.pages[k];
        const item = images[k];
        const img = el('img', { alt: '', decoding: 'async' });
        img.addEventListener('load', function () {
            if (img.parentNode !== page) return;
            const width = img.naturalWidth;
            const height = img.naturalHeight;
            if (width && height) {
                defaultRatio = width / height;
                if (item.width !== width || item.height !== height) {
                    item.width = width;
                    item.height = height;
                    resizePage(page, item);
                }
            }
            page.classList.add('ready');
        });
        img.addEventListener('error', function () {
            if (img.parentNode === page) page.classList.add('broken');
        });
        img.src = item.href;
        page.appendChild(img);
    }

    function unloadPage(page) {
        const img = page.querySelector('img');
        if (!img) return;
        img.removeAttribute('src');
        img.remove();
        page.classList.remove('ready', 'broken');
    }

    // Make page `k` the current one: load the pages around it, drop the rest
    function setStripPage(k) {
        strip.pages.forEach(function (page, i) {
            const keep = i >= k - STRIP_BEHIND && i <= k + STRIP_AHEAD;
            const loaded = !!page.querySelector('img');
            if (keep && !loaded) loadPage(i);
            else if (!keep && loaded) unloadPage(page);
        });
        if (k === strip.target) strip.target = -1;
        if (k === strip.page) return;
        strip.page = k;
        current = images[k].index;
        updateHeader(current);
        history.replaceState(history.state, '', hashFor(current));
    }

    // The page under the reading line (upper third of the screen)
    function pageAtScroll() {
        const pages = strip.pages;
        if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2) return pages.length - 1;
        const line = stage.scrollTop + stage.clientHeight * 0.3;
        let lo = 0;
        let hi = pages.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (pages[mid].offsetTop <= line) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    let scrollQueued = false;
    stage.addEventListener('scroll', function () {
        if (!strip || scrollQueued) return;
        scrollQueued = true;
        requestAnimationFrame(function () {
            scrollQueued = false;
            if (strip) setStripPage(pageAtScroll());
        });
    }, { passive: true });

    stage.addEventListener('scrollend', function () { if (strip) strip.target = -1; });
    stage.addEventListener('wheel', function () { if (strip) strip.target = -1; }, { passive: true });

    function stepPage(delta) {
        const base = strip.target >= 0 ? strip.target : strip.page;
        const k = Math.max(0, Math.min(strip.pages.length - 1, base + delta));
        strip.target = k;
        stage.scrollTo({ top: strip.pages[k].offsetTop, behavior: 'smooth' });
    }

    function scrollScreen(direction) {
        stage.scrollBy({ top: direction * stage.clientHeight * 0.9, behavior: 'smooth' });
    }

    // ---------------------------------------------------------------------
    // Zoom and mode switches
    // ---------------------------------------------------------------------

    function setZoom(mode) {
        if (ZOOM_MODES.indexOf(mode) < 0 || mode === zoom) return;
        // Keep the same spot of the current page in view
        let anchor = null;
        if (strip && strip.page >= 0) {
            const page = strip.pages[strip.page];
            anchor = { page: page, offset: (stage.scrollTop - page.offsetTop) / (page.offsetHeight || 1) };
        }
        zoom = mode;
        storageSet(ZOOM_STORAGE_KEY, mode);
        updateControls();
        if (anchor) {
            strip.target = -1;
            stage.scrollTop = anchor.page.offsetTop + anchor.offset * anchor.page.offsetHeight;
        } else {
            stage.scrollTo(0, 0);
        }
        if (!viewer.hidden) stage.focus({ preventScroll: true });
    }

    function cycleZoom() {
        setZoom(ZOOM_MODES[(ZOOM_MODES.indexOf(zoom) + 1) % ZOOM_MODES.length]);
    }

    function setManga(on) {
        manga = on;
        storageSet(MANGA_STORAGE_KEY, on ? 'on' : 'off');
        updateControls();
        if (current >= 0 && !viewer.hidden) {
            destroyStrip();
            render(current);
            stage.focus({ preventScroll: true });
        }
    }

    zoomButtons.forEach(function (button) {
        button.addEventListener('click', function () { setZoom(button.dataset.zoom); });
    });
    if (mangaBtn) mangaBtn.addEventListener('click', function () { setManga(!manga); });
    updateControls();

    // ---------------------------------------------------------------------
    // Opening, closing, navigation
    // ---------------------------------------------------------------------

    function openViewer(index, pushHistory) {
        const wasOpen = !viewer.hidden;
        current = index;

        if (!wasOpen) {
            returnFocus = document.activeElement;
            viewer.hidden = false;
            document.documentElement.classList.add('media-viewer-open');
        }
        // Render after the viewer is shown: the strip needs its layout to scroll
        render(index);
        if (!wasOpen) stage.focus({ preventScroll: true });

        if (pushHistory && !wasOpen) {
            history.pushState({ mediaViewer: true }, '', hashFor(index));
        } else {
            history.replaceState(history.state, '', hashFor(index));
        }
    }

    // Close the viewer UI without touching history.
    function hideViewer() {
        if (viewer.hidden) return;
        stopMedia();
        destroyStrip();
        stage.replaceChildren();
        viewer.hidden = true;
        document.documentElement.classList.remove('media-viewer-open');

        // Keep the last viewed file in sight in the listing / gallery.
        const item = items[current];
        const target = gallery && !gallery.hidden
            ? gallery.children[current]
            : item && item.link;
        if (target && target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
        if (returnFocus && document.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
        current = -1;
    }

    function closeViewer() {
        if (history.state && history.state.mediaViewer) {
            // popstate will hide the viewer
            history.back();
        } else {
            history.replaceState(history.state, '', urlWithoutHash());
            hideViewer();
        }
    }

    function step(delta) {
        if (current < 0 || items.length < 2) return;
        if (strip) {
            stepPage(delta);
            return;
        }
        openViewer((current + delta + items.length) % items.length, false);
    }

    closeBtn.addEventListener('click', closeViewer);

    // Click zones across the screen width: left third - previous file,
    // middle third - close the viewer, right third - next file.
    // In manga mode the side zones scroll the strip by a screen.
    // Clicks on video/audio players are left to their own controls.
    function zoneAt(event) {
        if (event.target.closest('video, audio, a, button')) return null;
        const x = event.clientX / window.innerWidth;
        if (items.length > 1 && x < 1 / 3) return 'prev';
        if (items.length > 1 && x > 2 / 3) return 'next';
        return 'close';
    }

    stage.addEventListener('click', function (event) {
        const zone = zoneAt(event);
        if (zone === 'prev') {
            if (strip) scrollScreen(-1); else step(-1);
        } else if (zone === 'next') {
            if (strip) scrollScreen(1); else step(1);
        } else if (zone === 'close') {
            closeViewer();
        }
    });

    // Show which action a click will do through the cursor shape
    stage.addEventListener('mousemove', function (event) {
        stage.dataset.zone = zoneAt(event) || '';
    });

    // Keys that scroll the stage natively when it has focus
    function scrollKeys() {
        if (strip) return ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' ', 'Home', 'End'];
        if (stage.scrollHeight > stage.clientHeight + 1) return ['ArrowUp', 'ArrowDown', ' '];
        return [];
    }

    function scrollByKey(event) {
        const h = stage.clientHeight;
        const amounts = {
            ArrowUp: -0.15 * h, ArrowDown: 0.15 * h,
            PageUp: -0.9 * h, PageDown: 0.9 * h,
            ' ': (event.shiftKey ? -0.9 : 0.9) * h,
        };
        if (event.key === 'Home') stage.scrollTo({ top: 0, behavior: 'smooth' });
        else if (event.key === 'End') stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
        else stage.scrollBy({ top: amounts[event.key], behavior: 'smooth' });
    }

    document.addEventListener('keydown', function (event) {
        if (viewer.hidden || event.ctrlKey || event.metaKey || event.altKey) return;

        if (scrollKeys().indexOf(event.key) >= 0) {
            if (strip) strip.target = -1;
            // Native scrolling is smooth and handles held keys well, but needs focus
            if (document.activeElement === stage) return;
            stage.focus({ preventScroll: true });
            scrollByKey(event);
            event.preventDefault();
            return;
        }

        switch (event.key) {
            case 'Escape':
                closeViewer();
                break;
            case 'ArrowLeft':
            case 'PageUp':
                step(-1);
                break;
            case 'ArrowRight':
            case 'PageDown':
                step(1);
                break;
            case 'Home':
                openViewer(0, false);
                break;
            case 'End':
                openViewer(items.length - 1, false);
                break;
            case 'z':
            case 'Z':
                cycleZoom();
                break;
            case 'm':
            case 'M':
                if (images.length > 1) setManga(!manga);
                break;
            case 'Tab': {
                // Keep focus inside the dialog
                const focusable = Array.from(viewer.querySelectorAll('a[href], button:not([hidden]), video, audio'))
                    .filter(function (node) { return node.offsetParent !== null; });
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (focusable.indexOf(document.activeElement) < 0) {
                    (event.shiftKey ? last : first).focus();
                } else if (event.shiftKey && document.activeElement === first) {
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    first.focus();
                } else {
                    return;
                }
                break;
            }
            default:
                return;
        }
        event.preventDefault();
    });

    // Swipe left/right on touch screens
    let touchStart = null;
    stage.addEventListener('touchstart', function (event) {
        if (strip) strip.target = -1;
        if (event.touches.length !== 1) { touchStart = null; return; }
        touchStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }, { passive: true });
    stage.addEventListener('touchend', function (event) {
        if (!touchStart || event.changedTouches.length !== 1) return;
        const dx = event.changedTouches[0].clientX - touchStart.x;
        const dy = event.changedTouches[0].clientY - touchStart.y;
        touchStart = null;
        // A zoomed image wider than the screen is panned, not flipped
        if (stage.scrollWidth > stage.clientWidth + 1) return;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
    }, { passive: true });

    // Open media files from the listing in the viewer
    items.forEach(function (item, index) {
        item.link.addEventListener('click', function (event) {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            openViewer(index, true);
        });
    });

    // Browser back/forward and manual hash edits
    function syncWithHash() {
        const index = indexFromHash();
        if (index >= 0) {
            if (index !== current) openViewer(index, false);
        } else {
            hideViewer();
        }
    }
    window.addEventListener('popstate', syncWithHash);
    window.addEventListener('hashchange', syncWithHash);

    // Direct link to a file in the viewer
    if (indexFromHash() >= 0) syncWithHash();
})();
