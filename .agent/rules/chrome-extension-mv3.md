# Chrome Extension (Manifest V3) Rules
- Always use Manifest V3 (manifest_version: 3) with a background service_worker instead of deprecated MV2 background pages.
- Follow strict Content Security Policy (CSP): never use inline scripts, eval(), or remotely hosted code.
- Request minimal host_permissions and API permissions in manifest.json.
- Use chrome.storage.local or chrome.storage.session safely; never expose sensitive tokens in content scripts or console logs.
