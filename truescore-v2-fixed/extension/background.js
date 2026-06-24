'use strict';

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ enabled: true });
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'UPDATE_BADGE') {
    const { fakeCount } = msg.payload;
    const tabId = sender.tab?.id;
    if (tabId) {
      chrome.action.setBadgeText({ text: fakeCount > 0 ? String(fakeCount) : '', tabId });
      chrome.action.setBadgeBackgroundColor({ color: fakeCount > 0 ? '#ef4444' : '#22c55e', tabId });
    }
    reply({ ok: true });
  }
  if (msg.type === 'SAVE_SCAN_RESULTS') {
    chrome.storage.local.set({ lastScan: msg.payload }, () => reply({ ok: true }));
    return true;
  }
  if (msg.type === 'GET_SCAN_RESULTS') {
    chrome.storage.local.get('lastScan', d => reply({ results: d.lastScan || null }));
    return true;
  }
  if (msg.type === 'TOGGLE_ENABLED') {
    chrome.storage.local.get('enabled', d => {
      const next = !d.enabled;
      chrome.storage.local.set({ enabled: next });
      reply({ enabled: next });
    });
    return true;
  }
  return true;
});
