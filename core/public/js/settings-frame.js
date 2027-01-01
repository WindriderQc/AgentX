// Keep the service's own editor, validation and save path in both directories.
// Embed only a registered screen on this origin, never a linked runtime.
window.AgentXSettingsFrame = function settingsFrame(entry) {
  if (!entry.embedded) return null;
  const url = new URL(entry.href, location.href);
  if (url.origin !== location.origin || url.username || url.password) return null;
  url.searchParams.set('view', 'screen');
  const iframe = document.createElement('iframe');
  iframe.title = entry.label;
  iframe.tabIndex = 0;
  iframe.allow = "microphone 'none'; camera 'none'";
  iframe.src = url.href;
  return iframe;
};
