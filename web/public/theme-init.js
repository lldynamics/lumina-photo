(function () {
  try {
    var raw = localStorage.getItem('lumina_prefs_v1');
    var prefs = raw ? JSON.parse(raw) : null;
    var validModes = ['system', 'light', 'paper', 'dark', 'oled'];
    var mode = prefs && validModes.indexOf(prefs.themeMode) !== -1 ? prefs.themeMode : 'system';
    var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = mode === 'system' ? (sysDark ? 'dark' : 'light') : mode;
    var isDark = resolved === 'dark' || resolved === 'oled';
    var root = document.documentElement;
    root.classList.toggle('dark', isDark);
    root.dataset.theme = resolved;
    if (prefs && prefs.tileStyle === 'sharp') root.dataset.tileStyle = 'sharp';
    var color = resolved === 'oled' ? '#000000' : resolved === 'dark' ? '#0f1115' : resolved === 'paper' ? '#faf8f4' : '#ffffff';
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', color);
  } catch (e) {}
})();
