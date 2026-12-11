"use strict";

// Clicking the toolbar icon opens the side panel. Unlike a popup, it stays
// open while files are dragged in or the page is clicked.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
