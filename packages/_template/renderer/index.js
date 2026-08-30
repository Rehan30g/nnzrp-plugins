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
  host.ui.registerSettingsTab({
    id: 'main',
    label: 'My Plugin',
    render: async (container) => {
      container.textContent = '';

      const note = (await host.storage.get('note')) || '';
      const input = document.createElement('input');
      input.value = note;
      input.placeholder = 'Type something — saved on blur';
      input.style.cssText =
        'width:100%;box-sizing:border-box;padding:0.5rem 0.65rem;background:var(--bg-surface);' +
        'color:var(--text-main);border:1px solid var(--border-light);border-radius:var(--radius-md);font:inherit;';
      input.addEventListener('change', () => {
        host.storage.set('note', input.value);
        host.ui.toast.success('Saved');
      });

      const wrap = document.createElement('div');
      wrap.className = 'plugin-scope';
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:0.6rem;max-width:480px;color:var(--text-main);';
      wrap.append(input);
      container.append(wrap);
    }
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
