import { ICONS } from './icons.js';

// Floating panel at the bottom of the canvas (DESIGN §6, §7):
//   - "Vibe" with a pending-changes badge (messages for the
//     agent go through the chat panel)
//   - connection and agent status (has the agent seen the latest commit?)
//   - when the agent has proposed changes: accept all / reject all
//   - the action hook on its top edge (the action graph, DESIGN §7). A
//     concept connected to it turns Vibe into Action and shows a 3-row
//     action context field. Action sends the connected network to the agent,
//     with the context as the master prompt pulling it.

const REFRESH_MS = 300;

const HOOK_TITLE =
  'Connect a concept to this hook to enable the action graph: the connected concepts run as a graph of actions, ' +
  'with the context you write here as the master prompt.';
const ACTION_TITLE =
  'Execute the connected concepts as a graph of connected actions: leaves first, in towards the action context, ' +
  'which pulls the graph.';

export class CommitPanel {
  constructor(parent, { mindMap, host, screenToWorld }) {
    this.mindMap = mindMap;
    this.host = host;
    this.screenToWorld = screenToWorld;

    this.element = document.createElement('div');
    this.element.className = 'commit-panel';
    this.element.innerHTML = `
      <div class="hook hook-top action-hook" title="${HOOK_TITLE}">
        <span class="hook-label">action</span><span class="hook-dot"></span>
      </div>
      <div class="proposal-row" hidden>
        <span class="proposal-count"></span>
        <span class="proposal-message"></span>
        <button type="button" class="panel-button accept-all"><span>Accept all</span></button>
        <button type="button" class="panel-button reject-all"><span>Reject all</span></button>
      </div>
      <div class="action-row" hidden>
        <textarea class="action-context" rows="3" spellcheck="false"
                  placeholder="Action context: what should the connected graph achieve?"></textarea>
      </div>
      <div class="commit-row">
        <span class="host-status"><span class="status-dot"></span><span class="status-text"></span></span>
        <button type="button" class="panel-button commit-button">
          <span class="commit-label">Vibe</span> <span class="pending-badge"></span><span class="action-play" hidden></span>
        </button>
      </div>`;
    parent.appendChild(this.element);

    const $ = (selector) => this.element.querySelector(selector);
    this.proposalRow = $('.proposal-row');
    this.proposalCount = $('.proposal-count');
    this.proposalMessage = $('.proposal-message');
    this.statusDot = $('.status-dot');
    this.statusText = $('.status-text');
    this.button = $('.commit-button');
    this.buttonLabel = $('.commit-label');
    this.badge = $('.pending-badge');
    this.play = $('.action-play');
    this.play.style.setProperty('--icon', `url(${ICONS.playSmall})`);
    this.hook = $('.action-hook');
    this.actionRow = $('.action-row');
    this.context = $('.action-context');

    $('.accept-all').addEventListener('click', () => this.mindMap.acceptProposals(this.mindMap.proposals()));
    $('.reject-all').addEventListener('click', () => this.mindMap.rejectProposals(this.mindMap.proposals()));
    this.button.addEventListener('click', () => (this.linked ? this.runAction() : this.commit()));
    this.bindActionHook();

    this.flash = null; // brief confirmation after a commit or an action
    host.onChange(() => this.render());
    this.timer = setInterval(() => this.render(), REFRESH_MS);
    this.render();
  }

  // --- Action graph ---

  bindActionHook() {
    // Pressing the hook starts a connection, like a card's hook: the
    // ToolManager follows the drag and links the concept it lands on.
    this.hook.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.mindMap.nodeLayer.dispatchEvent(
        new CustomEvent('hookconnectstart', {
          detail: { action: true, pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY },
        })
      );
    });

    // Where connections attach: the dot's centre, in node-layer coordinates
    // (world X, world -Y), leaving upwards.
    this.mindMap.actionAnchor = () => {
      const rect = this.hook.querySelector('.hook-dot').getBoundingClientRect();
      const { x, y } = this.screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { x, y: -y, nx: 0, ny: -1 };
    };

    this.context.addEventListener('input', () => this.mindMap.setActionContext(this.context.value));
    this.context.addEventListener('keydown', (e) => {
      e.stopPropagation(); // keep canvas shortcuts out of the text field
      if (e.key === 'Escape') this.context.blur();
    });
  }

  get linked() {
    return Boolean(this.mindMap.actionLink());
  }

  runAction() {
    if (this.button.disabled) return;
    const link = this.mindMap.actionLink();
    if (!link) return;
    const sent = this.host.runAction({
      root: this.mindMap.activeRoot,
      node: link.node,
      hook: link.hook,
      context: this.mindMap.actionContext(),
    });
    this.showFlash(sent ? 'Action sent to the agent' : 'No host · the action needs the agent');
  }

  // --- Commit ---

  async commit() {
    if (this.button.disabled) return;
    this.button.disabled = true;
    let n;
    if (this.host.online) {
      n = await this.host.commit();
    } else {
      // No host: commit locally so the diff can at least be inspected.
      const ops = this.mindMap.commit();
      console.log('[mindover] local commit (no host)', ops);
      n = 'local';
    }
    this.showFlash(n === null ? 'Nothing to commit' : `Committed #${n}`);
  }

  showFlash(text) {
    this.flash = text;
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flash = null;
      this.render();
    }, 2000);
    this.render();
  }

  render() {
    const linked = this.linked;
    // The hook needs a map to link into. Centred on whole pixels (a
    // translate(-50%) lands on a half pixel when the pill is odd-width).
    this.hook.hidden = !this.mindMap.activeRoot;
    this.hook.style.left = `${Math.round((this.element.clientWidth - this.hook.offsetWidth) / 2)}px`;
    this.actionRow.hidden = !linked;
    this.button.classList.toggle('action-mode', linked);
    this.play.hidden = !linked;
    if (linked) {
      // Remote edits show up, but never under the user's cursor.
      const context = this.mindMap.actionContext();
      if (document.activeElement !== this.context && this.context.value !== context) this.context.value = context;
      this.buttonLabel.textContent = 'Action';
      this.badge.hidden = true;
      this.button.disabled = !this.host.online;
      this.button.title = this.host.online ? ACTION_TITLE : 'No host: actions need the agent';
    } else {
      const pending = this.mindMap.createDiff().length;
      this.buttonLabel.textContent = 'Vibe';
      this.badge.innerHTML = pending ? `<span>${pending}</span>` : '';
      this.badge.hidden = !pending;
      this.button.disabled = !pending;
      this.button.title = pending ? `${pending} change${pending === 1 ? '' : 's'} since the last commit` : 'No changes';
    }

    const proposals = this.mindMap.proposals();
    this.proposalRow.hidden = !proposals.length;
    const concepts = proposals.filter((p) => p.element).length;
    const connections = proposals.length - concepts;
    this.proposalCount.textContent = `Agent proposed ${[
      concepts && `${concepts} concept${concepts === 1 ? '' : 's'}`,
      connections && `${connections} connection${connections === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' and ')}`;
    this.proposalMessage.textContent = this.host.agentMessage ? `“${this.host.agentMessage}”` : '';

    const { status, agent } = this.host;
    let text;
    let state = status;
    if (this.flash) text = this.flash;
    else if (status === 'offline') text = 'No host · changes are not saved';
    else if (status !== 'online') text = 'Connecting to host…';
    else if (agent?.listening && agent.cursor < agent.head) text = `Sending #${agent.head} to Claude…`;
    else if (agent?.listening) text = 'Connected to Claude';
    else if (!agent || agent.head === 0) text = 'No commits yet';
    else if (agent.cursor < agent.head) {
      text = `#${agent.head} ready · prompt your agent`;
      state = 'waiting';
    } else text = `Agent is up to date (#${agent.head})`;
    this.statusText.textContent = text;
    this.statusText.title =
      state === 'waiting'
        ? 'The commit is saved. Your coding agent picks it up on its next prompt (via the hook or mindover_sync).'
        : agent?.listening
          ? 'A Claude Code session is waiting: committing or chatting wakes it.'
          : '';
    this.statusDot.dataset.state = state;
  }

  dispose() {
    clearInterval(this.timer);
    clearTimeout(this.flashTimer);
    if (this.mindMap.actionAnchor) this.mindMap.actionAnchor = null;
    this.element.remove();
  }
}
