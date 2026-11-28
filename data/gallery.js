// Media gallery and fullscreen viewer.
//
// Rows of the listing that point to images, videos or audio files carry a
// `data-media` attribute (set by the server based on the file extension).
// This script:
//  - adds a "Gallery" view mode that shows those files as a thumbnail grid,
//  - opens media files in a fullscreen viewer instead of navigating away,
//  - lets the user flip through the opened files back and forth
//    (click zones, arrow keys, swipe), keeping the position in the URL hash so
//    the browser "Back" button closes the viewer and links can be shared.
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

    function render(index) {
        const item = items[index];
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

        titleEl.textContent = item.name;
        counterEl.textContent = (index + 1) + ' / ' + items.length;
        openEl.href = item.href;
        downloadEl.href = item.href;
        downloadEl.setAttribute('download', item.name);

        viewer.classList.toggle('single', items.length < 2);

        preloadNeighbours(index);
    }

    function openViewer(index, pushHistory) {
        const wasOpen = !viewer.hidden;
        current = index;
        render(index);

        if (!wasOpen) {
            returnFocus = document.activeElement;
            viewer.hidden = false;
            document.documentElement.classList.add('media-viewer-open');
            closeBtn.focus({ preventScroll: true });
        }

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
        openViewer((current + delta + items.length) % items.length, false);
    }

    closeBtn.addEventListener('click', closeViewer);

    // Click zones across the screen width: left third - previous file,
    // middle third - close the viewer, right third - next file.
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
        if (zone === 'prev') step(-1);
        else if (zone === 'next') step(1);
        else if (zone === 'close') closeViewer();
    });

    // Show which action a click will do through the cursor shape
    stage.addEventListener('mousemove', function (event) {
        stage.dataset.zone = zoneAt(event) || '';
    });

    document.addEventListener('keydown', function (event) {
        if (viewer.hidden || event.ctrlKey || event.metaKey || event.altKey) return;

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
            case 'Tab': {
                // Keep focus inside the dialog
                const focusable = Array.from(viewer.querySelectorAll('a[href], button:not([hidden]), video, audio'));
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && document.activeElement === first) {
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
        if (event.touches.length !== 1) { touchStart = null; return; }
        touchStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }, { passive: true });
    stage.addEventListener('touchend', function (event) {
        if (!touchStart || event.changedTouches.length !== 1) return;
        const dx = event.changedTouches[0].clientX - touchStart.x;
        const dy = event.changedTouches[0].clientY - touchStart.y;
        touchStart = null;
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
