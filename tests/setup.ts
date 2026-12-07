// Tests must not read the developer's local config; a test that needs the file sets its own path.
process.env.DSH_SUPERAGENT_BROWSER_TOOLS = '/nonexistent/browser-tools.json'
