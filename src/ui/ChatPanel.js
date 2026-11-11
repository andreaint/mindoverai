import { iconHtml } from './icons.js';

// Conversation with the coding agent, docked on the right of the canvas.
//
//   - user messages go to the agent through the host; a listening Claude Code
//     session is woken by them, others receive them on their next sync
//   - agent messages arrive through the mindover_reply tool
//   - system lines report deliveries ("Agent received #3 (woken)")
//   - permission cards let the user allow or deny the agent's tool calls,
//     or leave the decision to the terminal dialog
//
// The panel opens by itself when the agent asks for a permission.

export class ChatPanel {
  constructor(parent, host) {
    this.host = host;
    this.open = false;
    this.unread = 0;
    this.rendered = { messages: null, count: 0, permissions: '' };

    this.toggle = document.createElement('button');
    this.toggle.type = 'button';
    this.toggle.className = 'chat-toggle';
    this.toggle.title = 'Chat with the agent';
    this.toggle.setAttribute('aria-label', 'Chat with the agent');
    this.toggle.innerHTML = `${iconHtml('chat')}<span class="chat-unread" hidden></span>`;
    this.unreadBadge = this.toggle.querySelector('.chat-unread');
    this.toggle.addEventListener('click', () => this.setOpen(!this.open));

    this.element = document.createElement('aside');
    this.element.className = 'chat-panel';
    this.element.hidden = true;
    this.element.innerHTML = `
      <header class="chat-header">
        <span>Agent</span>
        <button type="button" class="chat-close" aria-label="Close chat">×</button>
      </header>
      <div class="chat-log" role="log" aria-live="polite"></div>
      <div class="chat-permissions"></div>
      <form class="chat-form">
        <textarea class="chat-input" rows="2" spellcheck="false"
                  placeholder="Message the agent… (Enter to send)"></textarea>
      </form>`;
    this.log = this.element.querySelector('.chat-log');
    this.permissionList = this.element.querySelector('.chat-permissions');
    this.input = this.element.querySelector('.chat-input');
    this.element.querySelector('.chat-close').addEventListener('click', () => this.setOpen(false));

    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keep canvas shortcuts out of the text field
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendInput();
      }
      if (e.key === 'Escape') this.input.blur();
    });
    this.permissionList.addEventListener('click', (e) => {
      const button = e.target.closest('button[data-behavior]');
      if (!button) return;
      host.sendVerdict(button.closest('.permission-card').dataset.id, button.dataset.behavior);
    });

    parent.append(this.toggle, this.element);
    host.onChange(() => this.render());
    this.render();
  }

  setOpen(open) {
    this.open = open;
    this.element.hidden = !open;
    this.toggle.classList.toggle('active', open);
    if (open) {
      this.unread = 0;
      this.log.scrollTop = this.log.scrollHeight;
      this.input.focus();
    }
    this.renderUnread();
  }

  sendInput() {
    if (this.host.sendChat(this.input.value)) this.input.value = '';
  }

  render() {
    this.renderMessages();
    this.renderPermissions();
    const online = this.host.online;
    this.input.disabled = !online;
    this.input.placeholder = online ? 'Message the agent… (Enter to send)' : 'No host: chat is unavailable';
  }

  // Append new messages; rebuild after a reconnect replaced the list.
  renderMessages() {
    const { messages } = this.host;
    if (messages !== this.rendered.messages) {
      this.log.replaceChildren();
      this.rendered = { ...this.rendered, messages, count: 0, seeded: false };
    }
    const atBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
    for (const message of messages.slice(this.rendered.count)) {
      this.log.appendChild(renderMessage(message));
      // History loaded on connect doesn't count as unread.
      if (!this.open && message.from === 'agent' && this.rendered.seeded) this.unread++;
    }
    const added = messages.length - this.rendered.count;
    this.rendered.count = messages.length;
    this.rendered.seeded = true;
    if (added && (atBottom || this.open)) this.log.scrollTop = this.log.scrollHeight;
    this.renderUnread();
  }

  renderPermissions() {
    const { permissions } = this.host;
    const key = permissions.map((p) => p.id).join(',');
    if (key === this.rendered.permissions) return;
    const isNew = permissions.some((p) => !this.rendered.permissions.split(',').includes(p.id));
    this.rendered.permissions = key;
    this.permissionList.replaceChildren(...permissions.map(renderPermission));
    if (isNew && !this.open) this.setOpen(true);
  }

  renderUnread() {
    this.unreadBadge.hidden = !this.unread;
    this.unreadBadge.innerHTML = `<span>${this.unread}</span>`;
  }
}

function renderMessage({ from, text, time }) {
  const el = document.createElement('div');
  el.className = `chat-message from-${from}`;
  const label = document.createElement('span');
  label.textContent = text;
  el.append(label);
  el.title = new Date(time).toLocaleString();
  return el;
}

function renderPermission(request) {
  const card = document.createElement('div');
  card.className = 'permission-card';
  card.dataset.id = request.id;
  const title = document.createElement('div');
  title.className = 'permission-title';
  title.textContent = `Allow ${request.tool}?`;
  const summary = document.createElement('div');
  summary.className = 'permission-summary';
  summary.textContent = request.summary;
  card.append(title, summary);
  if (request.preview && request.preview !== request.summary) {
    const pre = document.createElement('pre');
    pre.className = 'permission-preview';
    pre.textContent = request.preview;
    card.append(pre);
  }
  const actions = document.createElement('div');
  actions.className = 'permission-actions';
  actions.innerHTML = `
    <button type="button" class="panel-button allow" data-behavior="allow"><span>Allow</span></button>
    <button type="button" class="panel-button deny" data-behavior="deny"><span>Deny</span></button>
    <button type="button" class="panel-button" data-behavior="terminal"><span>Ask in terminal</span></button>`;
  card.append(actions);
  return card;
}
