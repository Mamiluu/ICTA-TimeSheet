// Copyright (c) 2026 Asya Hafidh <msanifuasiya@gmail.com>. All Rights Reserved.
// Proprietary and confidential. See LICENSE in the repository root.
//
// Gives every page the look of the organisation it belongs to: its accent colour,
// logo and name. The pages themselves are written for the first organisation, so
// this swaps in the right ones rather than each page being edited per customer.
//
// Whose look it is comes from the address (?org=, ?event=, ?code=) or, on the admin
// pages, from the person signed in; the server decides. The last answer is kept on
// this device so the next page opens already in the right colours.
(function(){
  var DEFAULT_NAME = 'ICT Authority';
  var DEFAULT_LOGO = 'icta_logo_cropped';

  var qs = new URLSearchParams(location.search);
  var ctx = [];
  ['org', 'event', 'code'].forEach(function(k){ if(qs.get(k)) ctx.push(k + '=' + encodeURIComponent(qs.get(k))); });
  // Who is signed in, as their organisation's public short address, set by the server at log in. Keeping the
  // remembered look per organisation stops one account on a shared browser from opening in another's logo.
  function cookieValue(name){
    var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }
  var orgSlug = /^[a-z0-9-]{1,60}$/.test(cookieValue('icta_org')) ? cookieValue('icta_org') : '';
  var cacheKey = 'brand:v2:' + (ctx.join('&') || ('session' + (orgSlug ? ':' + orgSlug : '')));
  var brand = null;

  function validHex(c){ return /^#[0-9a-f]{6}$/i.test(c || ''); }

  function setColours(b){
    if(!validHex(b.accent)) return;
    var s = document.documentElement.style;
    s.setProperty('--accent', b.accent);
    s.setProperty('--c-accent', b.accent);
    if(validHex(b.accentDark)) s.setProperty('--c-accent-dark', b.accentDark);
    if(validHex(b.accentWash)) s.setProperty('--c-accent-wash', b.accentWash);
  }

  function isOwnLogo(img){
    var src = img.getAttribute('src') || '';
    return img.id === 'orgLogoImg' || src.indexOf(DEFAULT_LOGO) !== -1;
  }

  // The name the pages were written with is replaced wherever it appears as text.
  function swapName(text){
    return text.split(DEFAULT_NAME).join(brand.orgName);
  }

  function walk(root){
    if(!brand) return;
    var renaming = brand.orgName && brand.orgName !== DEFAULT_NAME;
    if(root.nodeType === 1 && root.tagName === 'IMG'){
      if(brand.logoUrl && isOwnLogo(root) && root.getAttribute('src') !== brand.logoUrl) root.setAttribute('src', brand.logoUrl);
      return;
    }
    if(root.nodeType === 3){
      if(renaming && root.nodeValue.indexOf(DEFAULT_NAME) !== -1) root.nodeValue = swapName(root.nodeValue);
      return;
    }
    if(root.nodeType !== 1 && root.nodeType !== 9) return;
    var imgs = root.querySelectorAll ? root.querySelectorAll('img') : [];
    Array.prototype.forEach.call(imgs, function(img){ walk(img); });
    if(!renaming) return;
    var tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function(n){
        var p = n.parentNode && n.parentNode.nodeName;
        if(p === 'SCRIPT' || p === 'STYLE' || p === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
        return n.nodeValue.indexOf(DEFAULT_NAME) !== -1 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [];
    while(tw.nextNode()) nodes.push(tw.currentNode);
    nodes.forEach(function(n){ n.nodeValue = swapName(n.nodeValue); });
  }

  // The loading screen's markup is written with the platform's own mark and name, which belong to nobody's
  // organisation. They stay hidden (see .brand-wait in theme.css) until the organisation's own are in place.
  // Returns false while the loading screen has not been read from the page yet.
  function paintPreloader(b){
    var pl = document.querySelector('.preloader-logo'), po = document.querySelector('.preloader-org');
    if(!pl || !po) return false;
    // A picture keeps showing its old image while a new one downloads, so the previous mark would sit
    // beside the new name. Hide it until the organisation's own logo has arrived.
    if(b.logoUrl && pl.id !== 'preloaderLogo' && pl.getAttribute('src') !== b.logoUrl){
      pl.style.visibility = 'hidden';
      var show = function(){ pl.style.visibility = ''; };
      pl.onload = show; pl.onerror = show;
      setTimeout(show, 4000);
      pl.setAttribute('src', b.logoUrl);
    }
    po.textContent = b.orgName || '';
    return true;
  }

  function apply(b){
    if(!b || !b.orgName) return;
    brand = b;
    setColours(b);
    if(b.logoUrl){
      Array.prototype.forEach.call(document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]'), function(l){ l.setAttribute('href', b.logoUrl); });
    }
    paintPreloader(b);
    if(b.orgName !== DEFAULT_NAME && document.title.indexOf(DEFAULT_NAME) !== -1) document.title = swapName(document.title);
    if(document.body) walk(document.body);
    window.ORG_BRAND = b;
    release();
    document.dispatchEvent(new CustomEvent('brand:ready', { detail: b }));
  }

  // Text and images the page creates later (certificates, printouts) get the same treatment.
  function watch(){
    if(!window.MutationObserver || !document.body) return;
    new MutationObserver(function(muts){
      muts.forEach(function(m){ Array.prototype.forEach.call(m.addedNodes, function(n){ walk(n); }); });
    }).observe(document.body, { childList: true, subtree: true });
  }

  var cached = null;
  try{ cached = JSON.parse(localStorage.getItem(cacheKey) || 'null'); }catch(e){}
  if(cached){ brand = cached; setColours(cached); }

  // Until the organisation is known, the loading screen shows only its ring, never a name or a logo
  // that might be somebody else's. It is released when the answer arrives (or, if the look cannot be fetched at
  // all, the platform's own mark is the honest default). There is no timer: a server that is slow to wake up
  // must not make the loading screen fall back to another brand's logo.
  var root = document.documentElement;
  function release(){ root.classList.remove('brand-wait'); }
  root.classList.add('brand-wait');

  // The moment the loading screen exists in the page (before it is first drawn, and long before the rest of
  // the page has loaded) it is given what this browser already knows: the remembered look of this
  // organisation, or at least its logo, which the server serves from the short address in the cookie.
  var early = cached || (orgSlug ? { logoUrl: '/api/org-logo/' + orgSlug, orgName: '' } : null);
  if(early && window.MutationObserver){
    var seen = new MutationObserver(function(){
      if(paintPreloader(early)){ release(); seen.disconnect(); }
    });
    seen.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', function(){ seen.disconnect(); });
  }

  function start(){
    if(cached) apply(cached);
    watch();
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  fetch('/api/branding' + (ctx.length ? '?' + ctx.join('&') : ''), { credentials: 'include' })
    .then(function(r){ return r.json(); })
    .then(function(b){
      if(!b || !b.ok){ release(); return; }
      try{ localStorage.setItem(cacheKey, JSON.stringify(b)); }catch(e){}
      if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ apply(b); }); else apply(b);
    })
    .catch(function(){ /* keep the page as written */ release(); });
})();
