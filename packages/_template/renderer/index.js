// <My Plugin> — renderer entry.
//
// See ../../README.md and, in the app repo, docs/PLUGIN_CREATOR_GUIDE.md for the
// full `host` API. Everything registered through `host` auto-disposes on
// disable/uninstall; only undo things the host doesn't know about (timers,
// window listeners, global DOM nodes, a started backend) in deactivate().

const ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9"/></svg>';

export async function activate(host) {
  // Declarative settings — the host renders the form + auto-persists each field
  // to host.storage[key], shown as a subtab in the Plugins view. No DOM code.
  host.ui.registerSettings({
    title: 'My Plugin',
    sections: [{
      fields: [
        { key: 'note', type: 'text', label: 'Note', placeholder: 'Type something' },
        { key: 'enabled', type: 'toggle', label: 'Do the thing', default: true }
      ]
    }]
  });

  host.ui.registerMessageAction({
    id: 'log',
    icon: ICON,
    title: 'Log this message',
    visible: (msg) => msg.role === 'assistant',
    onClick: (msg) => host.log('message', msg.id, String(msg.content || '').slice(0, 80))
  });

  host.log('activated');
}

export function deactivate() {
  // Nothing extra to clean up — all registrations auto-dispose.
}
