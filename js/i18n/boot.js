// Runs before the page is shown (classic script in <head>, issue #24): sets <html lang> to the
// language the app will start in and, for any language but German (the inline text of
// index.html), hides the page until main.js has applied that catalog and removes
// html.i18n-pending; after 1.5 s it shows the page anyway. Same rule as detectLanguage() in
// i18n.js: a stored choice wins, otherwise English for an English first browser language.
(function () {
  var stored = null; // the settings key is SETTINGS_KEY in js/storage/storage-interface.js
  try {
    var settings = JSON.parse(localStorage.getItem('plattenregal_settings_v1') || 'null');
    stored = settings && settings.language;
  } catch (e) {
    // Storage blocked or unreadable: the browser language decides.
  }
  var langs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language];
  var first = String(langs[0] || '').toLowerCase();
  var lang = stored === 'de' || stored === 'en' ? stored : (first.indexOf('en') === 0 ? 'en' : 'de');
  var root = document.documentElement;
  root.lang = lang;
  if (lang !== 'de') {
    root.classList.add('i18n-pending');
    setTimeout(function () {
      root.classList.remove('i18n-pending');
    }, 1500);
  }
})();
