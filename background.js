// Клік по значку розширення відкриває сторінку пошуку.
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('names.html') }));
