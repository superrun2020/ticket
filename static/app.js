const state={status:'all',mailbox:'all',tag:'all',q:'',view:'all',priority:'all',category:'all',sort:'latest',tickets:[],categoryOptions:[],selected:null,messageBodies:{},listHasMore:false,listPageSize:100,listLoadingMore:false};
const $=s=>document.querySelector(s);const esc=s=>String(s??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const statusLabel={open:'待处理',pending:'等待客户',resolved:'已解决'};const priorityLabel={normal:'普通',high:'高优先级',urgent:'紧急'};const deliveryLabel={queued:'待发送',sending:'发送中',sent:'已发送',delivered:'已送达',read:'对方已读',failed:'发送失败',unknown:'状态未知',received:'已接收'};let deliveryPollTimer=null,refreshController=null,alertPreferences=null,listRequestSequence=0,workspaceGeneration=0,replyEditorEpoch=0,workspaceSessionDefinitive=true,pendingReplySends=[];
async function api(url,options={}){const{timeoutMs=30000,...fetchOptions}=options;const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),timeoutMs);const isForm=fetchOptions.body instanceof FormData;try{const r=await fetch(url,{headers:{...(isForm?{}:{'Content-Type':'application/json'}),...(fetchOptions.headers||{})},...fetchOptions,signal:controller.signal});if(r.status===401){window.location.replace('/login');throw new Error('AUTH_REQUIRED')}if(!r.ok)throw new Error(await r.text());return r.json()}catch(error){if(error.name==='AbortError')throw new Error('REQUEST_TIMEOUT');throw error}finally{clearTimeout(timeout)}}
function toast(msg){const t=$('#toast');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2400)}
function initials(name){return [...name].slice(0,2).join('').toUpperCase()}
function beginWorkspaceSwitch(){workspaceGeneration++;listRequestSequence++;workspaceSessionDefinitive=false;refreshController?.pauseWorkspaceSwitch();globalThis.FeishuUI?.invalidate()}
function replyResultMatches(record){return state.selected===record.id&&replyComposerState.ticketId===record.id&&record.editorEpoch===replyEditorEpoch&&record.workspace===state.session?.user.workspace_id}
function deferReplyResult(record){if(!pendingReplySends.includes(record))pendingReplySends.push(record)}
function finishReplyRefreshFailure(record){if(!workspaceSessionDefinitive){deferReplyResult(record);return false}if(!replyResultMatches(record))return false;$('#sendReply').disabled=false;toast('邮件已进入发送队列，但工单刷新失败，请手动刷新');return true}
async function finishReplyResult(record){if(!workspaceSessionDefinitive){deferReplyResult(record);if(record.queued&&!record.acknowledged)toast('邮件已进入发送队列，等待确认当前工作区后刷新');return false}if(!replyResultMatches(record))return false;const button=$('#sendReply');if(!record.queued){button.disabled=false;toast(record.error?.message.includes('INVALID_RECIPIENT')?'收件人格式不正确':'发送失败，请检查收件人后重试');return true}if(record.refreshFailed)return finishReplyRefreshFailure(record);if(!record.acknowledged){record.acknowledged=true;toast('邮件已进入发送队列');attachmentState.reply=[];$('#replyText').value=''}const generation=workspaceGeneration;let loaded;try{loaded=await load()}catch(error){record.refreshFailed=true;return finishReplyRefreshFailure(record)}if(!workspaceSessionDefinitive){record.refreshFailed=!loaded;deferReplyResult(record);return false}if(!replyResultMatches(record))return false;if(!loaded||generation!==workspaceGeneration){record.refreshFailed=true;return finishReplyRefreshFailure(record)}try{const opening=openTicket(record.id);record.editorEpoch=replyEditorEpoch;await opening}catch(error){record.refreshFailed=true;return finishReplyRefreshFailure(record)}return true}
async function reconcilePendingReplySends(){const records=pendingReplySends.splice(0);for(const record of records)await finishReplyResult(record)}
function currentListFilters(){return {status:state.status,mailbox:state.mailbox,tag:state.tag,q:state.q,view:state.view,priority:state.priority,category:state.category,sort:state.sort}}
function listFilterKey(filters){const value=filters||{};return JSON.stringify({status:value.status||'all',mailbox:value.mailbox||'all',tag:value.tag||'all',q:value.q||'',view:value.view||'all',priority:value.priority||'all',category:value.category||'all',sort:value.sort||'latest'})}
async function load(options={}){const workspace=state.session?.user.workspace_id,generation=workspaceGeneration,requestSequence=++listRequestSequence,append=options.append===true,filters=options.filters||currentListFilters(),p=new URLSearchParams(filters);const d=await api('/api/tickets?'+p);if(requestSequence!==listRequestSequence||generation!==workspaceGeneration||workspace!==state.session?.user.workspace_id||listFilterKey(filters)!==listFilterKey(currentListFilters())||options.expectedWorkspace&&options.expectedWorkspace!==workspace)return false;state.tickets=append?[...state.tickets,...d.tickets]:d.tickets;state.listHasMore=Boolean(d.has_more);state.mailboxes=(d.mailboxes||[]).filter(x=>x.enabled);state.categoryOptions=(d.category_options||[]).filter(x=>x!=='待分类');renderList();renderNav(d);updateMailboxUrl();return true}
function applySession(d){state.session=d;$('#workspaceSwitcher').innerHTML=d.workspaces.map(w=>`<option value="${w.id}">${esc(w.name)}</option>`).join('');$('#workspaceSwitcher').value=d.user.workspace_id;$('#profileName').textContent=d.user.display_name;$('#profileAvatar').textContent=initials(d.user.display_name).slice(0,1);$('#profileRole').textContent=d.user.is_admin?'管理员':'成员';$('#userAdminNav').hidden=!d.user.is_admin;$('#googleMailboxNav').hidden=!d.user.is_admin;$('#mailboxAdminNav').hidden=!d.user.is_admin;$('#mailServiceNav').hidden=!d.user.is_admin;$('#telegramNav').hidden=!d.user.is_admin;$('#workspaceSwitcher').onchange=e=>switchWorkspace(e.target.value,e.target)}
async function switchWorkspace(targetWorkspace,selector=$('#workspaceSwitcher'),authorizedOperation=null){if(state.workspaceSwitchPending)return false;const originalWorkspace=state.session.user.workspace_id;state.workspaceSwitchPending=true;selector.disabled=true;beginWorkspaceSwitch();try{try{if(authorizedOperation)await authorizedOperation();else await api('/api/workspaces/switch',{method:'POST',body:JSON.stringify({workspace_id:targetWorkspace})})}catch(error){/* The server may have switched before the response failed; verify below. */}let actualSession;try{actualSession=await api('/api/session')}catch(error){toast('无法确认工作区切换结果，请重试切换');return false}const actualWorkspace=actualSession.user.workspace_id;if(actualWorkspace===originalWorkspace){state.session=actualSession;workspaceSessionDefinitive=true;selector.value=originalWorkspace;if(refreshController)await refreshController.resumeWorkspace(originalWorkspace);if(targetWorkspace&&targetWorkspace!==originalWorkspace)toast('工作区切换失败，已恢复当前工作区');await reconcilePendingReplySends();return false}applySession(actualSession);state.mailbox=state.displayMode==='ticket'?'all':(actualSession.default_mailbox_id||'all');state.mailFolder='inbox';workspaceSessionDefinitive=true;await reconcilePendingReplySends();state.selected=null;$('#detail').innerHTML=emptyHtml();if(refreshController)await refreshController.workspaceChanged();await load();return true}finally{state.workspaceSwitchPending=false;selector.disabled=false;globalThis.FeishuUI?.changed()}}
let restoringMailboxUrl = false;
function updateMailboxUrl(push = false) {
  if (restoringMailboxUrl || typeof window === 'undefined' || !window.location?.href) return;
  const url = new URL(window.location.href);
  const mailbox = (state.mailboxes || []).find(item => item.id === state.mailbox);
  if (mailbox) {
    url.searchParams.set('mailbox', mailbox.email);
    url.searchParams.set('workspace', state.session.user.workspace_id);
  } else {
    url.searchParams.delete('mailbox');
    url.searchParams.delete('workspace');
  }
  if (url.href !== window.location.href) {
    window.history[push ? 'pushState' : 'replaceState'](null, '', url);
  }
}
async function loadSession() {
  const params = new URL(window.location.href).searchParams;
  const email = params.get('mailbox');
  const workspace = params.get('workspace');
  restoringMailboxUrl = true;
  try {
    let session = await api('/api/session');
    if (workspace && workspace !== session.user.workspace_id) {
      if (!session.workspaces.some(item => item.id === workspace)) throw new Error('MAILBOX_WORKSPACE_FORBIDDEN');
      await api('/api/workspaces/switch', {method: 'POST', body: JSON.stringify({workspace_id: workspace})});
      session = await api('/api/session');
    }
    applySession(session);
    state.mailbox = state.displayMode === 'ticket' ? 'all' : (session.default_mailbox_id || 'all');
    workspaceSessionDefinitive = true;
    await reconcilePendingReplySends();
    await load();
    if (email) {
      const mailbox = state.mailboxes.find(item => item.email.toLowerCase() === email.toLowerCase());
      if (mailbox) await selectMailbox(mailbox.id);
      else toast('当前账户无法访问此邮箱');
    }
  } finally {
    restoringMailboxUrl = false;
  }
  updateMailboxUrl();
  if (state.mailbox !== 'all') await refreshSelectedMailbox($('#refreshTickets'));
}
if (typeof window !== 'undefined') window.addEventListener('popstate', () => {
  beginWorkspaceSwitch();
  resetSelectedTicketView();
  void loadSession().then(() => refreshController?.workspaceChanged()).catch(() => toast('邮箱链接加载失败，请重试'));
});
function showLoadError(){const list=$('#ticketList');list.innerHTML='<div class="empty"><span>↻</span><h2>工单载入失败</h2><p>网络刚才出现波动，请重新载入。</p><button class="tool-button" id="retryLoad" type="button">重新载入</button></div>';$('#retryLoad').onclick=()=>startApp()}
async function startApp(){const list=$('#ticketList');list.innerHTML='<div class="loading">正在载入工单…</div>';for(let attempt=0;attempt<2;attempt++){try{await loadSession();if(!refreshController)await setupMailRefresh();void globalThis.FeishuUI?.ready();return}catch(error){if(error.message==='AUTH_REQUIRED')return;if(attempt===0)await new Promise(resolve=>setTimeout(resolve,1000))}}showLoadError()}
async function setupMailRefresh(){
  let audioContext=null;
  const audio={get state(){return audioContext?.state||'suspended'},async resume(){const AudioContext=window.AudioContext||window.webkitAudioContext;if(!AudioContext)return;audioContext=audioContext||new AudioContext();await audioContext.resume()},playTone(){if(!audioContext||audioContext.state!=='running')return;const oscillator=audioContext.createOscillator(),gain=audioContext.createGain();oscillator.frequency.value=740;gain.gain.setValueAtTime(.08,audioContext.currentTime);gain.gain.exponentialRampToValueAtTime(.001,audioContext.currentTime+.18);oscillator.connect(gain).connect(audioContext.destination);oscillator.start();oscillator.stop(audioContext.currentTime+.18)}};
  const notifications={get permission(){return 'Notification' in window?Notification.permission:'unsupported'},requestPermission:()=>Notification.requestPermission(),show(message){const notice=new Notification('收到新邮件',{body:`${message.subject} · ${message.sender_name}`,tag:`ticket-${message.ticket_id}`});notice.onclick=()=>{window.focus();openTicket(message.ticket_id);notice.close()}}};
  alertPreferences=MailRefresh.createAlertPreferences({storage:localStorage,audio,notifications});
  const soundToggle=$('#mailSoundToggle'),permissionButton=$('#notificationPermission'),disableSound=()=>{soundToggle.checked=false;alertPreferences.setSoundEnabled(false);toast('浏览器无法启用提示音，已关闭声音提醒')};soundToggle.checked=alertPreferences.soundEnabled();soundToggle.onchange=()=>alertPreferences.setSoundEnabled(soundToggle.checked).catch(disableSound);
  if(soundToggle.checked){const unlock=()=>{document.removeEventListener('pointerdown',unlock);document.removeEventListener('keydown',unlock);alertPreferences.setSoundEnabled(true).catch(disableSound)};document.addEventListener('pointerdown',unlock,{once:true});document.addEventListener('keydown',unlock,{once:true})}
  if(!('Notification' in window)||Notification.permission==='denied')permissionButton.hidden=true;else if(Notification.permission==='granted'){permissionButton.textContent='浏览器通知已开启';permissionButton.disabled=true}
  permissionButton.onclick=async()=>{try{const result=await alertPreferences.requestNotificationPermission();if(result==='granted'){permissionButton.textContent='浏览器通知已开启';permissionButton.disabled=true;toast('浏览器通知已开启')}else toast('浏览器通知未开启')}catch(error){toast('浏览器通知权限请求失败，请检查浏览器设置')}};
  refreshController=MailRefresh.createMailRefreshController({getWorkspace:()=>state.session?.user.workspace_id,fetchCursor:since=>api('/api/mail/inbound-cursor'+(since==null?'':`?since=${encodeURIComponent(since)}`)),refreshList:workspace=>load({preserveDetail:true,expectedWorkspace:workspace}),onMessages:messages=>{toast(messages.length===1?`收到新邮件：${messages[0].subject}`:`收到 ${messages.length} 封新邮件`);alertPreferences.alert(messages[0])},onStatus:update=>{const box=$('.refresh-tools'),button=$('#refreshTickets'),status=$('#refreshStatus');button.disabled=update.phase==='loading';button.textContent=update.phase==='loading'?'正在刷新列表…':'刷新工单列表';box.classList.toggle('error',update.phase==='error');if(update.phase==='success')status.textContent=`上次刷新 ${update.refreshedAt.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'})}`;if(update.phase==='error')status.textContent='列表刷新失败，请重试'},isVisible:()=>document.visibilityState==='visible'});
  $('#refreshTickets').onclick=()=>state.mailbox && state.mailbox !== 'all' ? refreshSelectedMailbox($('#refreshTickets')) : refreshController.refresh('manual');document.addEventListener('visibilitychange',()=>refreshController.visibilityChanged());window.addEventListener('beforeunload',()=>refreshController.stop());await refreshController.start();
}
async function refreshSelectedMailbox(button) {
  const mailbox = state.mailbox;
  if (!mailbox || mailbox === 'all' || button.disabled) return false;
  const workspace = state.session?.user.workspace_id;
  const generation = workspaceGeneration;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    await api(`/api/mailboxes/${encodeURIComponent(mailbox)}/sync`, {method: 'POST'});
    if (workspace !== state.session?.user.workspace_id || generation !== workspaceGeneration || mailbox !== state.mailbox) return false;
    await load();
    toast('邮箱收取完成');
    return true;
  } catch (error) {
    if (workspace === state.session?.user.workspace_id && generation === workspaceGeneration && mailbox === state.mailbox) {
      toast(error.message.includes('MAILBOX_SYNC_BUSY') ? '邮箱正在收取，请稍后刷新' : '邮箱收取失败，请重试');
    }
    return false;
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}
function renderNav(d){const total=Object.values(d.counts).reduce((a,b)=>a+b,0);$('#allCount').textContent=total;$('#unprocessedMetric').textContent=d.summary?.unprocessed||0;$('#unreadMetric').textContent=d.summary?.unread_messages||0;['open','pending','resolved'].forEach(x=>$(`#${x}Count`).textContent=d.counts[x]||0);const categories=['all',...d.category_options];$('#categoryChips').innerHTML=categories.map(x=>`<button class="category-chip ${state.category===x?'active':''}" data-category="${esc(x)}">${x==='all'?'✦ 全部':esc(x)} <b>${x==='all'?total:(d.category_counts[x]||0)}</b></button>`).join('');document.querySelectorAll('[data-category]').forEach(b=>b.onclick=()=>{state.category=b.dataset.category;load()});$('#tagNav').innerHTML=d.tag_options.filter(x=>x!=='未分类').map(tag=>`<button class="nav-item tag-filter ${state.tag===tag?'active':''}" data-tag="${esc(tag)}"><span>🏷</span>${esc(tag)}</button>`).join('');$('#mailboxNav').innerHTML=d.mailboxes.map(m=>`<div class="mailbox-row ${state.mailbox===m.id?'active':''}"><button class="nav-item mailbox ${state.mailbox===m.id?'active':''}" data-mailbox="${esc(m.id)}" title="${esc(m.email)}"><i class="dot" style="background:${m.color}"></i><span>${esc(m.name)}<small>${esc(m.email)} · ${esc(m.mailbox_tag)}</small></span><b>${m.ticket_count||0}</b></button>${state.mailbox===m.id?`<button type="button" class="mailbox-refresh" data-mailbox-refresh aria-label="刷新 ${esc(m.name)} 邮箱列表" title="刷新 ${esc(m.name)} 邮箱列表">↻</button>`:''}</div>`).join('');document.querySelectorAll('[data-mailbox]').forEach(b=>b.onclick=()=>{state.mailbox=state.mailbox===b.dataset.mailbox?'all':b.dataset.mailbox;state.tag='all';load()});document.querySelectorAll('[data-mailbox-refresh]').forEach(b=>b.onclick=()=>refreshSelectedMailbox(b));document.querySelectorAll('[data-tag]').forEach(b=>b.onclick=()=>{state.tag=state.tag===b.dataset.tag?'all':b.dataset.tag;state.mailbox='all';load()})}
function renderList(){if(!state.tickets.length){$('#ticketList').innerHTML='<div class="empty"><span>⌕</span><h2>没有找到工单</h2><p>试试调整筛选条件。</p></div>';return}$('#ticketList').innerHTML=state.tickets.map(t=>`<article class="ticket-card ${t.id===state.selected?'active':''}" data-id="${t.id}"><div class="card-top"><div class="customer-avatar">${esc(initials(t.customer_name))}</div><div class="customer">${esc(t.customer_name)}</div>${t.unread?'<i class="unread"></i>':''}<span class="time">${relativeTime(t.updated_at)}</span></div><div class="subject">${esc(t.subject)}</div><div class="preview">${esc(t.preview)}</div><div class="card-meta"><span class="badge ${t.status}">${statusLabel[t.status]}</span><span class="badge ai-category ${t.ai_category==='疑似垃圾邮件'?'spam':''}">✦ ${esc(t.ai_category||'待分类')}</span><span class="badge">${esc(t.mailbox_name)}</span><span class="priority ${t.priority}">${t.priority==='normal'?'':priorityLabel[t.priority]}</span></div></article>`).join('');document.querySelectorAll('.ticket-card').forEach(c=>c.onclick=()=>openTicket(c.dataset.id))}
function relativeTime(s){const mins=Math.max(1,Math.round((Date.now()-new Date(s).getTime())/60000));return mins<60?`${mins} 分钟前`:mins<1440?`${Math.floor(mins/60)} 小时前`:`${Math.floor(mins/1440)} 天前`}
function formatTime(s){if(!s)return'尚未同步';const value=new Date(s);if(Number.isNaN(value.getTime()))return String(s);return value.toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}
function emptyHtml(){return '<div class="empty"><span>✉</span><h2>选择一个工单</h2><p>在左侧选择工单后即可查看并回复客户。</p></div>'}
async function openTicket(id){state.selected=id;renderList();const d=await api('/api/tickets/'+id);const t=d.ticket;const categoryOptions=state.categoryOptions.map(x=>`<option value="${esc(x)}"></option>`).join('');const categorySource=t.ai_category_status==='pending'?'等待 AI 识别':t.ai_category_source==='manual'?'人工调整 · 已加入 AI 学习样本':`AI 自动识别${t.ai_category_confidence!=null?` · ${Math.round(Number(t.ai_category_confidence)*100)}%`:''}`;$('#detail').classList.add('mobile-open');$('#detail').innerHTML=`<div class="detail-head"><div class="detail-head-top"><div><h2>${esc(t.subject)}</h2><div class="ticket-id">${t.id} · ${esc(t.mailbox_name)} &lt;${esc(t.mailbox_email)}&gt;</div></div><div class="detail-actions"><button class="tool-button translate-ticket-button" id="translateTicket">文 译为中文</button><button class="tool-button" id="analyzeTicket">✦ AI 整理</button><select class="status-select" id="priority"><option value="normal">普通优先级</option><option value="high">高优先级</option><option value="urgent">紧急</option></select><select class="status-select" id="status"><option value="open">待处理</option><option value="pending">等待客户</option><option value="resolved">已解决</option></select></div></div><div class="contact-strip"><span>客户　<strong>${esc(t.customer_name)}</strong></span><span>邮箱　<strong>${esc(t.customer_email)}</strong></span><span>负责人　<strong>${esc(t.assignee)}</strong></span><label class="ticket-category-field"><span>分类</span><input id="ticketCategory" list="ticketCategoryOptions" maxlength="40" value="${esc(t.ai_category||'其他')}" aria-label="工单分类"><datalist id="ticketCategoryOptions">${categoryOptions}</datalist><small id="ticketCategorySource">${esc(categorySource)}</small></label></div></div><div id="aiPanel"></div><div class="conversation">${d.messages.map(messageHtml).join('')}</div><div class="reply-box"><div class="reply-top">回复给　<strong>${esc(t.customer_name)} &lt;${esc(t.customer_email)}&gt;</strong></div><textarea id="replyText" dir="auto" placeholder="可直接输入中文，选择下方目标语言翻译…"></textarea><div class="reply-foot"><div class="ai-tools"><button class="tool-button suggest-button" id="suggestReply">✦ AI 建议回复</button><button class="tool-button" data-translate="en">中 → 英文</button><button class="tool-button" data-translate="fa">中 → 波斯语</button><button class="tool-button" data-translate="ru">中 → 俄语</button></div><label><input type="checkbox" id="closeAfter"> 发送并解决</label><button class="send" id="sendReply">发送回复</button></div></div>`;$('#status').value=t.status;$('#priority').value=t.priority;$('#status').onchange=e=>patchTicket(id,{status:e.target.value});$('#priority').onchange=e=>patchTicket(id,{priority:e.target.value});$('#ticketCategory').onchange=async e=>{const value=e.target.value.trim();if(!value)return toast('分类不能为空');e.target.disabled=true;try{await patchTicket(id,{ai_category:value},false);$('#ticketCategorySource').textContent='人工调整 · 已加入 AI 学习样本';toast('分类已保存，AI 会学习本次调整')}finally{e.target.disabled=false}};$('#sendReply').onclick=()=>sendReply(id);$('#suggestReply').onclick=()=>suggestReply(id);$('#translateTicket').onclick=()=>translateLatestIncoming($('#translateTicket'));document.querySelectorAll('[data-translate]').forEach(b=>b.onclick=()=>translateReply(b.dataset.translate,b));$('#analyzeTicket').onclick=()=>analyzeTicket(id)}

function categoryPickerMarkup(ticket){
  const category=ticket.ai_category||'待分类';
  const source=ticket.ai_category_status==='pending'?'等待 AI 识别':ticket.ai_category_source==='manual'?'人工调整 · AI 已学习':`AI 自动识别${ticket.ai_category_confidence!=null?` · ${Math.round(Number(ticket.ai_category_confidence)*100)}%`:''}`;
  return `<div class="ticket-category-picker">
    <span class="ticket-category-label">标签</span>
    <button class="ticket-category-trigger ${category==='疑似垃圾邮件'?'spam':''}" id="ticketCategoryTrigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-label="选择工单标签"><i>⌂</i><strong id="ticketCategoryValue">${esc(category)}</strong><span class="ticket-category-action">选择标签</span><b>⌄</b></button>
    <span class="ticket-category-source" id="ticketCategorySource">${esc(source)}</span>
    <div class="ticket-category-popover" id="ticketCategoryPopover" hidden>
      <div class="category-popover-head"><div><strong>工单标签</strong><small>选择已有标签或创建新标签</small></div><span>AI 学习</span></div>
      <label class="category-search">⌕<input id="ticketCategorySearch" maxlength="40" placeholder="搜索或输入新标签"></label>
      <div class="category-option-list" id="ticketCategoryOptions" role="listbox">${state.categoryOptions.map(x=>`<button type="button" role="option" data-ticket-category="${esc(x)}" class="${x===category?'selected':''}"><i>✦</i><span>${esc(x)}</span>${x===category?'<b>✓</b>':''}</button>`).join('')}</div>
      <button class="category-create" id="ticketCategoryCreate" type="button" hidden>＋ 创建标签 “<span></span>”</button>
    </div>
  </div>`;
}

async function openTicketV2(id){
  state.selected=id;renderList();const d=await api('/api/tickets/'+id);const t=d.ticket;
  $('#detail').classList.add('mobile-open');
  $('#detail').innerHTML=`<div class="detail-head"><div class="detail-head-top"><div><h2>${esc(t.subject)}</h2><div class="ticket-id">${t.id} · ${esc(t.mailbox_name)} &lt;${esc(t.mailbox_email)}&gt;</div></div><div class="detail-actions"><button class="tool-button translate-ticket-button" id="translateTicket">文 译为中文</button><button class="tool-button" id="analyzeTicket">✦ AI 整理</button><select class="status-select" id="priority"><option value="normal">普通优先级</option><option value="high">高优先级</option><option value="urgent">紧急</option></select><select class="status-select" id="status"><option value="open">待处理</option><option value="pending">等待客户</option><option value="resolved">已解决</option></select></div></div><div class="contact-strip"><span>客户　<strong>${esc(t.customer_name)}</strong></span><span>邮箱　<strong>${esc(t.customer_email)}</strong></span><span>负责人　<strong>${esc(t.assignee)}</strong></span>${categoryPickerMarkup(t)}</div></div><div id="aiPanel"></div><div class="conversation">${d.messages.map(messageHtml).join('')}</div><div class="reply-box"><div class="reply-top">回复给　<strong>${esc(t.customer_name)} &lt;${esc(t.customer_email)}&gt;</strong></div><textarea id="replyText" dir="auto" placeholder="可直接输入中文，选择下方目标语言翻译…"></textarea><div class="reply-foot"><div class="ai-tools"><button class="tool-button suggest-button" id="suggestReply">✦ AI 建议回复</button><button class="tool-button" data-translate="en">中 → 英文</button><button class="tool-button" data-translate="fa">中 → 波斯语</button><button class="tool-button" data-translate="ru">中 → 俄语</button></div><label><input type="checkbox" id="closeAfter"> 发送并解决</label><button class="send" id="sendReply">发送回复</button></div></div>`;
  $('#status').value=t.status;$('#priority').value=t.priority;
  $('#status').onchange=e=>patchTicket(id,{status:e.target.value});$('#priority').onchange=e=>patchTicket(id,{priority:e.target.value});
  const trigger=$('#ticketCategoryTrigger'),popover=$('#ticketCategoryPopover'),search=$('#ticketCategorySearch'),create=$('#ticketCategoryCreate');
  trigger.onclick=e=>{e.stopPropagation();popover.hidden=!popover.hidden;trigger.setAttribute('aria-expanded',String(!popover.hidden));if(!popover.hidden)search.focus()};
  popover.onclick=e=>e.stopPropagation();
  const saveCategory=async value=>{value=value.trim();if(!value)return;trigger.disabled=true;try{await patchTicket(id,{ai_category:value},false);$('#ticketCategoryValue').textContent=value;$('#ticketCategorySource').textContent='人工调整 · AI 已学习';trigger.classList.toggle('spam',value==='疑似垃圾邮件');popover.hidden=true;trigger.setAttribute('aria-expanded','false');toast('标签已保存，AI 会学习本次调整')}finally{trigger.disabled=false}};
  document.querySelectorAll('[data-ticket-category]').forEach(button=>button.onclick=()=>saveCategory(button.dataset.ticketCategory));
  search.oninput=()=>{const value=search.value.trim(),lower=value.toLowerCase();document.querySelectorAll('[data-ticket-category]').forEach(button=>button.hidden=!button.dataset.ticketCategory.toLowerCase().includes(lower));const exists=state.categoryOptions.some(x=>x.toLowerCase()===lower);create.hidden=!value||exists;create.querySelector('span').textContent=value};
  search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();const value=search.value.trim();if(value)saveCategory(value)}if(e.key==='Escape'){popover.hidden=true;trigger.setAttribute('aria-expanded','false')}};
  create.onclick=()=>saveCategory(search.value);
  $('#sendReply').onclick=()=>sendReply(id);$('#suggestReply').onclick=()=>suggestReply(id);$('#translateTicket').onclick=()=>translateLatestIncoming($('#translateTicket'));document.querySelectorAll('[data-translate]').forEach(b=>b.onclick=()=>translateReply(b.dataset.translate,b));$('#analyzeTicket').onclick=()=>analyzeTicket(id);
}
openTicket=openTicketV2;
document.addEventListener('click',()=>{const popover=$('#ticketCategoryPopover'),trigger=$('#ticketCategoryTrigger');if(popover&&!popover.hidden){popover.hidden=true;trigger?.setAttribute('aria-expanded','false')}});

async function translateReply(targetLanguage,button){const text=$('#replyText').value.trim();if(!text)return toast('请先输入中文内容');const labels={en:'英文',fa:'波斯语（伊朗）',ru:'俄语'};button.disabled=true;try{const d=await api('/api/ai/translate',{method:'POST',body:JSON.stringify({text,target_language:targetLanguage})});$('#replyText').value=d.text;toast(`已翻译为${labels[targetLanguage]}，请确认后发送`)}catch(e){toast(e.message.includes('AI_NOT_CONFIGURED')?'尚未配置 AI 密钥':'翻译失败，请稍后重试')}finally{button.disabled=false}}
async function suggestReply(id){const button=$('#suggestReply');button.disabled=true;button.textContent='AI 正在生成…';try{const d=await api(`/api/tickets/${id}/suggest-reply`,{method:'POST'});$('#replyText').value=d.draft;$('#replyText').focus();toast('AI 建议已填入，请检查后发送')}catch(e){toast(e.message.includes('AI_NOT_CONFIGURED')?'尚未配置 AI 密钥':'建议回复生成失败')}finally{button.disabled=false;button.textContent='✦ AI 建议回复'}}
async function analyzeTicket(id){const panel=$('#aiPanel');panel.innerHTML='<div class="ai-panel">AI 正在整理邮件…</div>';try{const d=await api(`/api/tickets/${id}/analyze`,{method:'POST'});const a=d.analysis;panel.innerHTML=`<div class="ai-panel"><h3>✦ AI 邮件整理</h3><div class="ai-grid"><span><b>摘要：</b>${esc(a.summary)}</span><span><b>意图：</b>${esc(a.intent)}</span><span><b>紧急程度：</b>${esc(a.urgency)}</span><span><b>情绪：</b>${esc(a.sentiment)}</span></div>${a.actions?.length?`<ul class="ai-actions">${a.actions.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`:''}${a.reply_draft_zh?`<button class="tool-button" id="useDraft">使用中文草稿</button>`:''}</div>`;if(a.reply_draft_zh)$('#useDraft').onclick=()=>{$('#replyText').value=a.reply_draft_zh}}catch(e){panel.innerHTML='<div class="ai-panel">AI 尚未配置或暂时不可用。</div>'}}
function deliveryStatusMarkup(m){if(m.direction!=='outbound')return '';const status=m.delivery_status||'unknown',detail=status==='read'?'追踪图片已加载；部分邮箱会拦截图片，未显示已读不代表对方未阅读':status==='sent'?'收件服务器已接受邮件；尚未收到最终送达回执':status==='delivered'?'已收到送达回执':status==='failed'?(m.delivery_error||'投递失败'):'邮件仍在处理';return `<span class="delivery-status ${esc(status)}" data-delivery-message="${esc(m.id)}" title="${esc(detail)}">${status==='read'||status==='delivered'?'✓✓':status==='sent'?'✓':'○'} ${esc(deliveryLabel[status]||deliveryLabel.unknown)}</span>`}
function messageHtml(m){state.messageBodies[m.id]=m.body;return `<div class="message ${m.direction}"><div class="customer-avatar">${m.direction==='outbound'?'O':esc(initials(m.sender_name))}</div><div class="message-body"><div class="message-info"><strong>${esc(m.sender_name)}</strong> · ${new Date(m.created_at).toLocaleString('zh-CN')} ${m.direction==='inbound'?`<button class="message-translate" data-translate-message="${esc(m.id)}">译为中文</button>`:deliveryStatusMarkup(m)}</div><div class="bubble">${esc(m.body)}</div><div class="message-translation" hidden></div></div></div>`}
async function refreshDeliveryStatuses(ticketId){if(state.selected!==ticketId)return;try{const d=await api('/api/tickets/'+ticketId);d.messages.filter(m=>m.direction==='outbound').forEach(m=>{const current=document.querySelector(`[data-delivery-message="${CSS.escape(m.id)}"]`);if(current)current.outerHTML=deliveryStatusMarkup(m)})}catch(e){}}
async function translateIncoming(messageId,button){const body=state.messageBodies[messageId];if(!body)return toast('未找到邮件内容');const output=button.closest('.message-body').querySelector('.message-translation');button.disabled=true;button.textContent='翻译中…';try{const d=await api('/api/ai/translate',{method:'POST',body:JSON.stringify({text:body,target_language:'zh'})});output.innerHTML=`<b>中文译文</b><div>${esc(d.text)}</div>`;output.hidden=false;button.textContent='已翻译'}catch(e){button.disabled=false;button.textContent='译为中文';toast('邮件翻译失败')}}
async function translateLatestIncoming(topButton){const buttons=[...document.querySelectorAll('[data-translate-message]')];const latest=buttons.at(-1);if(!latest)return toast('当前工单没有客户邮件');if(latest.disabled){latest.closest('.message-body').querySelector('.message-translation')?.scrollIntoView({behavior:'smooth',block:'center'});return toast('最新邮件已翻译')}topButton.disabled=true;topButton.textContent='翻译中…';await translateIncoming(latest.dataset.translateMessage,latest);topButton.disabled=false;topButton.textContent='文 译为中文';latest.closest('.message-body').querySelector('.message-translation')?.scrollIntoView({behavior:'smooth',block:'center'})}
async function patchTicket(id,changes,notify=true){await api('/api/tickets/'+id,{method:'PATCH',body:JSON.stringify(changes)});if(notify)toast('工单已更新');await load()}
async function sendReply(id){const body=$('#replyText').value.trim();if(!body)return toast('请输入回复内容');$('#sendReply').disabled=true;await api(`/api/tickets/${id}/reply`,{method:'POST',body:JSON.stringify({body,close_after_send:$('#closeAfter').checked})});toast('邮件已进入发送队列');await load();openTicket(id)}
document.querySelectorAll('[data-status]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-status]').forEach(x=>x.classList.remove('active'));b.classList.add('active');state.status=b.dataset.status;state.mailbox='all';state.tag='all';load()});
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-view]').forEach(x=>x.classList.remove('selected'));b.classList.add('selected');state.view=b.dataset.view;load()});
$('#sortFilter').onchange=e=>{state.sort=e.target.value;load()};
$('#priorityFilter').onchange=e=>{state.priority=e.target.value;load()};
let timer;$('#search').oninput=e=>{clearTimeout(timer);timer=setTimeout(()=>{state.q=e.target.value;load()},250)};
document.addEventListener('click',e=>{const button=e.target.closest('[data-translate-message]');if(button)translateIncoming(button.dataset.translateMessage,button)});
$('#logoutButton').onclick=async()=>{await api('/api/auth/logout',{method:'POST'});window.location.replace('/login')};
async function openAiSettings(){const d=await api('/api/ai/settings');$('#aiProvider').value=d.settings.provider;$('#aiModel').value=d.settings.model;$('#aiKey').value='';$('#keyState').textContent=d.settings.key_configured?'✓ API Key 已安全配置':'尚未配置 API Key';$('#aiSettingsStatus').textContent='';$('#aiSettingsDialog').showModal()}
$('#aiSettingsButton').onclick=openAiSettings;
$('#saveAi').onclick=async()=>{const payload={provider:$('#aiProvider').value,model:$('#aiModel').value.trim(),api_key:$('#aiKey').value.trim()||null};await api('/api/ai/settings',{method:'POST',body:JSON.stringify(payload)});$('#keyState').textContent='✓ API Key 已安全配置';$('#aiKey').value='';$('#aiSettingsStatus').textContent='设置已保存'};
$('#testAi').onclick=async()=>{$('#aiSettingsStatus').textContent='正在测试连接…';try{await api('/api/ai/test',{method:'POST'});$('#aiSettingsStatus').textContent='✓ DeepSeek 连接正常'}catch(e){$('#aiSettingsStatus').textContent='连接失败，请检查 Key 和模型'}};

async function openTelegramSettings(){try{const d=await api('/api/integrations/telegram/settings');const s=d.settings;$('#telegramEnabled').checked=!!s.enabled;$('#telegramBotToken').value='';$('#telegramTokenState').textContent=s.bot_token_configured?'✓ Bot Token 已安全配置':'尚未配置 Bot Token';$('#telegramProxyUrl').value=s.proxy_url||'';$('#telegramAllowedChats').value=s.allowed_chat_ids||'';$('#telegramPollSeconds').value=s.poll_seconds||5;$('#telegramWorkspace').innerHTML=(state.session?.workspaces||[]).map(w=>`<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('');$('#telegramWorkspace').value=s.workspace_id||state.session?.user?.workspace_id||'geekforest';$('#telegramSettingsStatus').textContent=s.last_update_id?`已同步到 update ${s.last_update_id}`:'';$('#telegramSettingsDialog').showModal()}catch(e){toast('仅管理员可配置 Telegram')}}
$('#telegramNav').onclick=openTelegramSettings;
$('#saveTelegramSettings').onclick=async()=>{const button=$('#saveTelegramSettings');const payload={enabled:$('#telegramEnabled').checked,bot_token:$('#telegramBotToken').value.trim()||null,proxy_url:$('#telegramProxyUrl').value.trim(),allowed_chat_ids:$('#telegramAllowedChats').value.trim(),workspace_id:$('#telegramWorkspace').value,poll_seconds:Number($('#telegramPollSeconds').value||5)};if(payload.enabled&&!payload.bot_token&&!$('#telegramTokenState').textContent.includes('已安全配置')){$('#telegramSettingsStatus').textContent='启用前请填写 Bot Token';return}button.disabled=true;button.textContent='正在保存…';try{const d=await api('/api/integrations/telegram/settings',{method:'POST',body:JSON.stringify(payload)});$('#telegramBotToken').value='';$('#telegramTokenState').textContent=d.settings.bot_token_configured?'✓ Bot Token 已安全配置':'尚未配置 Bot Token';$('#telegramSettingsStatus').textContent=d.settings.enabled?'Telegram 拉取已启用，收到新消息会自动建工单':'Telegram 拉取已关闭';await load()}catch(e){$('#telegramSettingsStatus').textContent='保存失败，请检查 Token、代理地址和工作区'}finally{button.disabled=false;button.textContent='保存并启用'}};
async function openUserAdmin(){try{const d=await api('/api/admin/users');state.adminData=d;$('#userList').innerHTML=d.users.map(u=>`<div class="user-row"><span><b>${esc(u.display_name)}</b><small> @${esc(u.username)}</small></span><small>${u.workspace_ids.map(id=>esc(d.workspaces.find(w=>w.id===id)?.name||id)).join('、')}</small></div>`).join('');$('#workspaceChecks').innerHTML=d.workspaces.map(w=>`<label><input type="checkbox" value="${esc(w.id)}"> <span>${esc(w.name)}</span><small>${esc(w.id)}</small></label>`).join('');$('#userAdminStatus').textContent='';$('#workspaceAdminStatus').textContent='';if(!$('#userAdminDialog').open)$('#userAdminDialog').showModal();return d}catch(e){toast('仅超级管理员可管理账户')}}
const topMenuToggle = $('#topMenuToggle');
function closeTopMenu(restoreFocus = false) {
  if (topMenuToggle.getAttribute('aria-expanded') !== 'true') return;
  topMenuToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus) topMenuToggle.focus();
}
topMenuToggle.onclick = () => {
  const opening = topMenuToggle.getAttribute('aria-expanded') !== 'true';
  topMenuToggle.setAttribute('aria-expanded', String(opening));
};
$('#topMenu').addEventListener('click', event => {
  if (event.target.closest('button')) closeTopMenu(true);
}, true);
document.addEventListener('click', event => {
  if (!event.target.closest('.top-navigation')) closeTopMenu();
});
document.addEventListener('focusin', event => {
  if (!event.target.closest('.top-navigation')) closeTopMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeTopMenu(true);
});
$('#userAdminNav').onclick=openUserAdmin;
$('#createWorkspace').onclick=async()=>{const button=$('#createWorkspace');const payload={name:$('#newWorkspaceName').value.trim(),slug:$('#newWorkspaceSlug').value.trim()||null};if(!payload.name){$('#workspaceAdminStatus').textContent='请填写工作区名称';return}button.disabled=true;button.textContent='正在创建…';try{const d=await api('/api/admin/workspaces',{method:'POST',body:JSON.stringify(payload)});$('#newWorkspaceName').value='';$('#newWorkspaceSlug').value='';await loadSession();await openUserAdmin();const created=document.querySelector(`#workspaceChecks input[value="${CSS.escape(d.workspace.id)}"]`);if(created)created.checked=true;$('#workspaceAdminStatus').textContent=`工作区“${d.workspace.name}”已创建`}catch(e){$('#workspaceAdminStatus').textContent=e.message.includes('WORKSPACE_EXISTS')?'工作区标识已存在，请换一个':'创建失败：标识只能使用小写字母、数字和中划线'}finally{button.disabled=false;button.textContent='新建工作区'}};
async function openGoogleMailboxes(){try{const d=await api('/api/admin/google-mailboxes');$('#googleMailboxList').innerHTML=d.mailboxes.length?d.mailboxes.map(m=>`<button type="button" class="google-mailbox-row" data-google-email="${esc(m.mailbox_email)}" data-google-code="${esc(m.project_code)}" data-google-tag="${esc(m.mailbox_tag)}"><span><b>${esc(m.project_code)}</b><small>${esc(m.mailbox_email)}</small></span><em>${esc(m.mailbox_tag)}</em></button>`).join(''):'<div class="empty-admin-list">尚未录入 Google 邮箱</div>';$('#googleTagSuggestions').innerHTML=d.tag_suggestions.map(x=>`<option value="${esc(x)}"></option>`).join('');document.querySelectorAll('[data-google-email]').forEach(b=>b.onclick=()=>{$('#googleProjectCode').value=b.dataset.googleCode;$('#googleMailboxEmail').value=b.dataset.googleEmail;$('#googleMailboxTag').value=b.dataset.googleTag;$('#googleAppPassword').value='';$('#googleMailboxStatus').textContent='正在编辑，密码留空即保留原密码'});$('#googleMailboxStatus').textContent='';$('#googleMailboxDialog').showModal()}catch(e){toast('仅超级管理员可管理 Google 邮箱')}}
$('#googleMailboxNav').onclick=openGoogleMailboxes;
$('#saveGoogleMailbox').onclick=async()=>{const button=$('#saveGoogleMailbox');const payload={project_code:$('#googleProjectCode').value.trim(),mailbox_email:$('#googleMailboxEmail').value.trim(),app_password:$('#googleAppPassword').value||null,mailbox_tag:$('#googleMailboxTag').value.trim()};if(!payload.project_code||!payload.mailbox_email||!payload.mailbox_tag){$('#googleMailboxStatus').textContent='请填写项目代号、邮箱和标签';return}button.disabled=true;button.textContent='正在保存…';try{await api('/api/admin/google-mailboxes',{method:'POST',body:JSON.stringify(payload)});$('#googleAppPassword').value='';await openGoogleMailboxes();$('#googleMailboxStatus').textContent='Google 邮箱已安全保存，将自动加入收件任务';await load()}catch(e){$('#googleMailboxStatus').textContent='保存失败：新邮箱需要 16 位 Google 应用专用密码'}finally{button.disabled=false;button.textContent='保存邮箱'}};
async function openMailboxTags(){const d=await api('/api/mailbox-tags');const stat=Object.fromEntries(d.stats.map(x=>[x.tag,x]));$('#tagSummary').innerHTML=d.options.filter(x=>x!=='未分类').map(tag=>{const s=stat[tag]||{};return `<div class="tag-stat"><b>${esc(tag)}</b><small>${s.mailboxes||0} 个邮箱 · ${s.tickets||0} 封工单</small><button type="button" class="tool-button" data-analyze-tag="${esc(tag)}">AI 汇总解读</button></div>`}).join('');$('#mailboxTagList').innerHTML=d.mailboxes.map(m=>`<label class="mailbox-tag-row"><span><b>${esc(m.name)}</b><small>${esc(m.email)}</small></span><select data-tag-mailbox="${m.id}">${d.options.map(x=>`<option value="${esc(x)}" ${x===m.mailbox_tag?'selected':''}>${esc(x)}</option>`).join('')}</select></label>`).join('');$('#tagAiResult').textContent='';document.querySelectorAll('[data-tag-mailbox]').forEach(s=>s.onchange=async()=>{await api(`/api/mailboxes/${s.dataset.tagMailbox}/tag`,{method:'PATCH',body:JSON.stringify({tag:s.value})});toast('邮箱标签已保存');await load()});document.querySelectorAll('[data-analyze-tag]').forEach(b=>b.onclick=async()=>{$('#tagAiResult').textContent=`正在汇总 ${b.dataset.analyzeTag}…`;try{const x=await api(`/api/mailbox-tags/${encodeURIComponent(b.dataset.analyzeTag)}/analyze`,{method:'POST'});$('#tagAiResult').textContent=x.analysis}catch(e){$('#tagAiResult').textContent='汇总失败，请检查 AI 设置'}});$('#mailboxTagsDialog').showModal()}
$('#mailboxTagsButton').onclick=openMailboxTags;
function openComposePage(){if(!state.mailboxes?.length)return toast('当前工作区没有可用发件邮箱');const preferred=state.mailbox!=='all'&&state.mailboxes.some(m=>m.id===state.mailbox)?state.mailbox:state.mailboxes[0].id;state.selected=null;renderList();$('#detail').classList.add('mobile-open');$('#detail').innerHTML=`<div class="compose-page"><div class="compose-page-head"><div><small>NEW OUTBOUND TICKET</small><h2>写邮件</h2><p>发送新邮件后会自动建立工单，客户回复将回流到这张工单。</p></div><button type="button" class="tool-button" id="cancelCompose">返回工单</button></div><form id="composePageForm" class="compose-form"><label>发件邮箱<select id="composePageMailbox">${state.mailboxes.map(m=>`<option value="${esc(m.id)}" ${m.id===preferred?'selected':''}>${esc(m.name)} &lt;${esc(m.email)}&gt;</option>`).join('')}</select></label><label>收件人<input id="composePageTo" type="email" autocomplete="off" placeholder="name@example.com" required></label><div class="compose-recipient-row"><label>抄送<input id="composePageCc" autocomplete="off" placeholder="多个地址用逗号分隔"></label><label>密送<input id="composePageBcc" autocomplete="off" placeholder="多个地址用逗号分隔"></label></div><label>主题<input id="composePageSubject" maxlength="300" placeholder="输入邮件主题" required></label><label>正文<textarea id="composePageBody" maxlength="20000" placeholder="输入要发送的内容…" required></textarea><div class="compose-ai-tools"><span>AI 辅助</span><button type="button" class="tool-button" data-compose-ai="polish">✦ AI 润色</button><button type="button" class="tool-button" data-compose-ai="en">中 → 英文</button><button type="button" class="tool-button" data-compose-ai="fa">中 → 波斯语</button><button type="button" class="tool-button" data-compose-ai="ru">中 → 俄语</button></div><div id="composePageStatus" class="settings-status"></div><div class="compose-page-actions"><button type="button" class="tool-button" id="cancelComposeBottom">取消</button><button type="submit" class="send" id="sendComposePage">创建工单并发送</button></div></form></div>`;const cancel=()=>{state.selected=null;$('#detail').classList.remove('mobile-open');$('#detail').innerHTML=emptyHtml()};$('#cancelCompose').onclick=cancel;$('#cancelComposeBottom').onclick=cancel;document.querySelectorAll('[data-compose-ai]').forEach(button=>button.onclick=()=>composeAi(button.dataset.composeAi,button));$('#composePageForm').onsubmit=async event=>{event.preventDefault();const button=$('#sendComposePage');const payload={mailbox_id:$('#composePageMailbox').value,to_email:$('#composePageTo').value.trim(),cc:$('#composePageCc').value.trim(),bcc:$('#composePageBcc').value.trim(),subject:$('#composePageSubject').value.trim(),body:$('#composePageBody').value.trim()};if(!payload.subject||!payload.body)return;button.disabled=true;button.textContent='正在加入发送队列…';try{const d=await api('/api/tickets/compose',{method:'POST',body:JSON.stringify(payload)});state.status='all';state.selected=d.ticket_id;await load();await openTicket(d.ticket_id);toast(`工单 ${d.ticket_id} 已创建，邮件已进入发送队列`)}catch(e){$('#composePageStatus').textContent=e.message.includes('INVALID_RECIPIENT')?'邮箱地址格式不正确，请检查收件人、抄送或密送':e.message.includes('value is not a valid email')?'收件人邮箱格式不正确':'创建失败，请稍后重试';button.disabled=false;button.textContent='创建工单并发送'}};setTimeout(()=>$('#composePageTo').focus(),0)};
async function composeAi(action,button){const input=$('#composePageBody'),text=input.value.trim();if(!text)return toast('请先输入邮件正文');button.disabled=true;button.textContent=action==='polish'?'AI 润色中…':'翻译中…';try{const target=action==='polish'?null:action;const d=await api(`/api/ai/${action==='polish'?'polish':'translate'}`,{method:'POST',body:JSON.stringify({text,target_language:target||'zh'})});input.value=d.text;toast(action==='polish'?'AI 润色完成，请确认后发送':'翻译完成，请确认后发送')}catch(e){toast(e.message.includes('AI_NOT_CONFIGURED')?'尚未配置 AI 密钥':'AI 处理失败，请稍后重试')}finally{button.disabled=false;button.textContent=action==='polish'?'✦ AI 润色':({'en':'中 → 英文',fa:'中 → 波斯语',ru:'中 → 俄语'}[action]||'AI 操作')}}
$('#composeButton').onclick=openComposePage;
$('#sendComposedMail').onclick=async()=>{const button=$('#sendComposedMail');const payload={mailbox_id:$('#composeMailbox').value,to_email:$('#composeTo').value.trim(),cc:$('#composeCc').value.trim(),bcc:$('#composeBcc').value.trim(),subject:$('#composeSubject').value.trim(),body:$('#composeBody').value.trim()};if(!payload.mailbox_id||!payload.to_email||!payload.subject||!payload.body){$('#composeStatus').textContent='请填写发件邮箱、收件人、主题和正文';return}button.disabled=true;button.textContent='正在加入发送队列…';try{const d=await api('/api/tickets/compose',{method:'POST',body:JSON.stringify(payload)});$('#composeTo').value=$('#composeCc').value=$('#composeBcc').value=$('#composeSubject').value=$('#composeBody').value='';$('#composeDialog').close();state.status='all';state.selected=d.ticket_id;await load();await openTicket(d.ticket_id);toast(`工单 ${d.ticket_id} 已创建，邮件已进入发送队列`)}catch(e){$('#composeStatus').textContent=e.message.includes('INVALID_RECIPIENT')?'邮箱地址格式不正确，请检查收件人、抄送或密送':e.message.includes('value is not a valid email')?'收件人邮箱格式不正确':'创建失败，请稍后重试'}finally{button.disabled=false;button.textContent='创建工单并发送'}};
$('#createUser').onclick=async()=>{const workspace_ids=[...document.querySelectorAll('#workspaceChecks input:checked')].map(x=>x.value);const button=$('#createUser');if(!workspace_ids.length){$('#userAdminStatus').textContent='请至少选择一个工作区';return}button.disabled=true;button.textContent='正在创建…';try{await api('/api/admin/users',{method:'POST',body:JSON.stringify({username:$('#newUsername').value.trim(),display_name:$('#newDisplayName').value.trim(),password:$('#newPassword').value,workspace_ids})});$('#newUsername').value=$('#newDisplayName').value=$('#newPassword').value='';await openUserAdmin();$('#userAdminStatus').textContent='账户已创建并分配工作区'}catch(e){$('#userAdminStatus').textContent='创建失败：用户名需至少 3 位，密码需至少 10 位'}finally{button.disabled=false;button.textContent='创建并分配'}};

const mailServiceState={data:null,tab:'mailboxes',loading:null,loadedAt:0,error:null};
function mailServiceStatusPill(text,ok){return `<span class="status-pill ${ok?'ok':'warn'}">${ok?'✓':'!'} ${esc(text)}</span>`}
function renderMailService(){const data=mailServiceState.data,root=$('#mailServiceContent');if(!data){root.innerHTML='<div class="mail-service-empty"><b>正在读取 Mail2…</b>请稍候</div>';return}const health=$('#mailServiceHealth');health.className=`service-health ${data.service.live?'':'degraded'}`;health.textContent=data.service.live?`● Mail2 在线 · ${data.domains.length} 个域名 · ${data.mailboxes.length} 个邮箱`:`● Mail2 暂时不可访问，显示最近同步记录`;document.querySelectorAll('[data-mail-service-tab]').forEach(x=>x.classList.toggle('active',x.dataset.mailServiceTab===mailServiceState.tab));if(mailServiceState.tab==='domains'){root.innerHTML=data.domains.length?`<div class="mail-service-grid">${data.domains.map(d=>`<article class="mail-service-card"><div class="mail-service-card-head"><div><h3>${esc(d.name)}</h3><p>${esc(d.description||'Mail2 邮件域名')} · 最近同步 ${esc(formatTime(d.synced_at))}</p></div><b class="count">${d.mailbox_count||0} 个邮箱</b></div><div class="status-row">${mailServiceStatusPill(d.enabled?'域名已启用':'域名已停用',d.enabled)}${mailServiceStatusPill('记录已同步',true)}</div></article>`).join('')}</div>`:'<div class="mail-service-empty"><b>暂无域名</b>点击“新增域名”开始配置。</div>';return}if(mailServiceState.tab==='mailboxes'){root.innerHTML=data.mailboxes.length?`<div class="mail-service-grid">${data.mailboxes.map(m=>`<article class="mail-service-card"><div class="mail-service-card-head"><div><h3>${esc(m.email)}</h3><p>${esc(m.display_name||m.domain_name)}${m.workspace_id?` · ${esc(m.workspace_id)}`:''} · ${esc(m.mailbox_tag||'未分类')}</p></div><b class="count">${m.ticket_count||0} 工单</b></div><div class="status-row">${mailServiceStatusPill(m.enabled?'Mail2 已启用':'Mail2 已停用',m.enabled)}${mailServiceStatusPill(m.ticket_connected?'已接入工单':'未接入工单',m.ticket_connected)}${mailServiceStatusPill(m.password_configured?'凭据已配置':'历史账号无本地凭据',m.password_configured)}${m.sync_updated_at?mailServiceStatusPill(`同步 ${formatTime(m.sync_updated_at)}`,true):''}</div></article>`).join('')}</div>`:'<div class="mail-service-empty"><b>暂无邮箱</b>点击“新增邮箱”创建第一个账户。</div>';return}if(mailServiceState.tab==='create-domain'){root.innerHTML=`<form class="mail-service-form" id="createMailDomainForm"><h3>新增 Mail2 域名</h3><p>在邮件服务中创建域名记录；创建后仍需完成 MX、SPF、DKIM 和 DMARC。</p><label>域名<input id="newMailDomain" autocomplete="off" placeholder="example.com" required></label><label>用途说明<input id="newMailDomainDescription" maxlength="255" placeholder="例如：产品客服邮箱"></label><div id="mailServiceFormStatus" class="settings-status"></div><div class="settings-actions"><button type="submit" class="send">新增域名</button></div></form>`;$('#createMailDomainForm').onsubmit=createMailDomain;return}const domainOptions=data.domains.filter(d=>d.enabled).map(d=>`<option value="${esc(d.name)}">${esc(d.name)}</option>`).join(''),workspaceOptions=data.workspaces.filter(w=>w.id===state.session.user.workspace_id).map(w=>`<option value="${esc(w.id)}">${esc(w.name)}</option>`).join(''),tagOptionsFor=id=>(Array.isArray(data.tag_suggestions)?data.tag_suggestions:(data.tag_suggestions[id]||[])).map(t=>`<option value="${esc(t)}">${esc(t)}</option>`).join(''),initialWorkspace=state.session.user.workspace_id;root.innerHTML=data.domains.length?`<form class="mail-service-form" id="createMailMailboxForm"><h3>新增 Mail2 邮箱</h3><p>创建成功后自动加入所选工单工作区，并开始收发邮件。</p><div class="form-row"><label>所属域名<select id="newMailMailboxDomain">${domainOptions}</select></label><label>邮箱前缀<input id="newMailMailboxUsername" maxlength="64" placeholder="support" required></label></div><label>显示名称<input id="newMailMailboxDisplay" maxlength="255" placeholder="例如：产品客服"></label><div class="form-row"><label>工作区<select id="newMailMailboxWorkspace">${workspaceOptions}</select></label><label>邮箱标签<select id="newMailMailboxTag">${tagOptionsFor(initialWorkspace)}</select></label></div><label>邮箱密码<div class="inline-input-action"><input id="newMailMailboxPassword" type="text" minlength="8" autocomplete="new-password" required><button type="button" class="tool-button" id="useMailDefaultPassword">使用默认密码</button></div><small>默认规则：pass@邮箱前缀2026。</small></label><div id="mailServiceFormStatus" class="settings-status"></div><div class="settings-actions"><button type="submit" class="send">创建并接入工单</button></div></form>`:'<div class="mail-service-empty"><b>请先新增域名</b>邮箱必须创建在已有 Mail2 域名下。</div>';if($('#createMailMailboxForm')){$('#newMailMailboxWorkspace').onchange=e=>{$('#newMailMailboxTag').innerHTML=tagOptionsFor(e.target.value)};$('#useMailDefaultPassword').onclick=()=>{const username=$('#newMailMailboxUsername').value.trim().toLowerCase();if(!username)return $('#mailServiceFormStatus').textContent='请先填写邮箱前缀';$('#newMailMailboxPassword').value=`pass@${username}2026`};$('#createMailMailboxForm').onsubmit=createMailMailbox}}
const renderMailServiceBase=renderMailService;
renderMailService=function(){const data=mailServiceState.data,root=$('#mailServiceContent');if(!data)return renderMailServiceBase();if(mailServiceState.tab!=='domains'&&mailServiceState.tab!=='mailboxes')return renderMailServiceBase();const incomplete=data.domains.filter(d=>!d.readiness?.complete).length,health=$('#mailServiceHealth');health.className=`service-health ${data.service.live&&incomplete===0?'':'degraded'}`;health.textContent=data.service.live?`● Mail2 在线 · ${data.domains.length} 个域名 · ${data.mailboxes.length} 个邮箱${incomplete?` · ${incomplete} 个域名待补全`:' · 全部认证完整'}`:'● Mail2 暂时不可访问，显示最近同步记录';document.querySelectorAll('[data-mail-service-tab]').forEach(x=>x.classList.toggle('active',x.dataset.mailServiceTab===mailServiceState.tab));if(mailServiceState.tab==='domains'){root.innerHTML=data.domains.length?`<div class="mail-service-grid domain-status-grid">${data.domains.map(d=>{const ready=d.readiness||{checks:[],passed_count:0,complete:false};return `<article class="mail-service-card domain-status-card ${ready.complete?'complete':'incomplete'}"><div class="mail-service-card-head"><div><h3>${esc(d.name)}</h3><p>${esc(d.description||'Mail2 邮件域名')} · ${ready.passed_count||0}/6 项已通过</p></div><b class="count ${ready.complete?'ready':'pending'}">${ready.complete?'配置完整':`待补 ${6-(ready.passed_count||0)} 项`}</b></div>${!ready.complete?'<div class="domain-warning">请补全未通过项目，避免收信或发信被拒绝。</div>':''}<div class="domain-checks">${(ready.checks||[]).map((check,index)=>`<div class="domain-check ${check.passed?'passed':'pending'}"><span>${check.passed?'✓':index+1}</span><div><b>${esc(check.name)}</b><small>${esc(check.detail)}</small></div><em>${check.passed?'已通过':'待完成'}</em></div>`).join('')}</div></article>`}).join('')}</div>`:'<div class="mail-service-empty"><b>暂无域名</b>点击“新增域名”开始配置。</div>';return}root.innerHTML=data.mailboxes.length?`<div class="mail-service-grid">${data.mailboxes.map(m=>`<article class="mail-service-card"><div class="mail-service-card-head"><div><h3>${esc(m.email)}</h3><p>${esc(m.display_name||m.domain_name)}${m.workspace_id?` · ${esc(m.workspace_id)}`:''} · ${esc(m.mailbox_tag||'未分类')}</p></div><b class="count">${m.ticket_count||0} 工单</b></div><div class="status-row">${mailServiceStatusPill(m.enabled?'Mail2 已启用':'Mail2 已停用',m.enabled)}${mailServiceStatusPill(m.ticket_connected?'已接入工单':'未接入工单',m.ticket_connected)}${mailServiceStatusPill(m.password_configured?'凭据已配置':'历史账号无本地凭据',m.password_configured)}${mailServiceStatusPill(m.domain_complete?'域名认证 6/6':`域名认证 ${m.domain_passed_count||0}/6`,m.domain_complete)}${m.sync_updated_at?mailServiceStatusPill(`同步 ${formatTime(m.sync_updated_at)}`,true):''}</div>${m.domain_complete?'':`<div class="domain-warning">${esc(m.domain_name)} 认证未完整，请到“域名”页补全。</div>`}</article>`).join('')}</div>`:'<div class="mail-service-empty"><b>暂无邮箱</b>点击“新增邮箱”创建第一个账户。</div>'};
async function preloadMailService(force=false){if(!force&&mailServiceState.data&&Date.now()-mailServiceState.loadedAt<300000)return mailServiceState.data;if(mailServiceState.loading)return mailServiceState.loading;mailServiceState.loading=api('/api/admin/mail-service').then(data=>{mailServiceState.data=data;mailServiceState.loadedAt=Date.now();mailServiceState.error=null;return data}).catch(error=>{mailServiceState.error=error;throw error}).finally(()=>{mailServiceState.loading=null});return mailServiceState.loading}
function showMailServiceError(e){const message=String(e?.message||e);let title='邮件设置加载失败',detail='Mail2 服务暂时不可访问，请稍后重试。';if(message.includes('ADMIN_REQUIRED')){title='需要管理员权限';detail='当前账户不是管理员，请使用 admin 账户重新登录。'}else if(message.includes('AUTH_REQUIRED')){title='登录已过期';detail='请重新登录后再次打开设置。'}$('#mailServiceHealth').className='service-health degraded';$('#mailServiceHealth').textContent='● 加载失败';$('#mailServiceContent').innerHTML=`<div class="mail-service-error"><b>${esc(title)}</b>${esc(detail)}<div class="settings-actions"><button type="button" class="tool-button" id="retryMailService">重新加载</button></div></div>`;$('#retryMailService').onclick=()=>loadMailService(true);toast(title)}
async function loadMailService(force=false){if(mailServiceState.data)renderMailService();else renderMailServiceBase();try{await preloadMailService(force);renderMailService()}catch(e){showMailServiceError(e)}}
async function openMailService(){mailServiceState.tab='mailboxes';$('#mailServiceDialog').showModal();await loadMailService()}
async function createMailDomain(event){event.preventDefault();const button=event.currentTarget.querySelector('button[type="submit"]');button.disabled=true;button.textContent='正在创建…';try{await api('/api/admin/mail-service/domains',{method:'POST',body:JSON.stringify({name:$('#newMailDomain').value.trim(),description:$('#newMailDomainDescription').value.trim()})});toast('Mail2 域名已创建');mailServiceState.tab='domains';await loadMailService()}catch(e){$('#mailServiceFormStatus').textContent=e.message.includes('DOMAIN_EXISTS')?'域名已经存在':'创建失败，请检查域名格式和 Mail2 服务'}finally{button.disabled=false;button.textContent='新增域名'}}
async function createMailMailbox(event){event.preventDefault();const button=event.currentTarget.querySelector('button[type="submit"]'),payload={domain:$('#newMailMailboxDomain').value,username:$('#newMailMailboxUsername').value.trim(),display_name:$('#newMailMailboxDisplay').value.trim(),password:$('#newMailMailboxPassword').value,workspace_id:$('#newMailMailboxWorkspace').value,mailbox_tag:$('#newMailMailboxTag').value};button.disabled=true;button.textContent='正在创建…';try{await api('/api/admin/mail-service/mailboxes',{method:'POST',body:JSON.stringify(payload)});toast(`${payload.username}@${payload.domain} 已创建并接入工单`);mailServiceState.tab='mailboxes';await loadMailService();await load()}catch(e){$('#mailServiceFormStatus').textContent=e.message.includes('MAILBOX_EXISTS')?'邮箱已经存在':e.message.includes('INVALID_WORKSPACE')?'工作区不存在':'创建失败，请检查填写内容和 Mail2 服务'}finally{button.disabled=false;button.textContent='创建并接入工单'}}
document.querySelectorAll('[data-mail-service-tab]').forEach(button=>button.onclick=()=>{mailServiceState.tab=button.dataset.mailServiceTab;renderMailService()});
$('#closeMailService').onclick=()=>$('#mailServiceDialog').close();
$('#mailServiceNav').onclick=openMailService;
$('#syncMailService').onclick=async()=>{const button=$('#syncMailService');button.disabled=true;button.textContent='同步中…';try{const result=await api('/api/admin/mail-service/sync',{method:'POST'});toast(`已同步 ${result.domains} 个域名、${result.mailboxes} 个邮箱`);await loadMailService(true)}catch(e){toast('Mail2 同步失败，请稍后重试')}finally{button.disabled=false;button.textContent='同步 Mail2'}};
$('#openAiFromSettings').onclick=()=>{$('#mailServiceDialog').close();openAiSettings()};
$('#aiSettingsButton').onclick=openAiSettings;
window.TicketMailboxUI?.init({state,api,esc,selectMailbox});
startApp();
// Allow comma/semicolon/newline-separated To recipients in the full composer.
const composeButtonHandler=$('#composeButton').onclick;$('#composeButton').onclick=()=>{composeButtonHandler();const field=$('#composePageTo');if(field){field.type='text';field.placeholder='name@example.com，可输入多个地址'}};

const attachmentState={reply:[],compose:[]};
let replyComposerState={ticketId:null,parentMessageId:null,mode:'reply',preview:null};
function humanSize(bytes){const n=Number(bytes||0);return n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`}
function attachmentLinks(files){return files?.length?`<div class="message-attachments">${files.map(f=>`<a class="attachment-link" href="/api/attachments/${encodeURIComponent(f.id)}" target="_blank" rel="noopener">📎 ${esc(f.filename)} <small>${humanSize(f.size)}</small></a>`).join('')}</div>`:''}
function renderPickedAttachments(kind){const root=$(`#${kind}AttachmentList`);if(!root)return;root.innerHTML=attachmentState[kind].length?attachmentState[kind].map((file,index)=>`<button type="button" class="picked-attachment" data-remove-attachment="${kind}:${index}" title="移除附件">📎 ${esc(file.name)} <small>${humanSize(file.size)}</small> ×</button>`).join(''):'<span class="attachment-hint">可点击上传，或直接把截图/文件粘贴到正文框。</span>';document.querySelectorAll(`[data-remove-attachment^="${kind}:"]`).forEach(button=>button.onclick=()=>{const index=Number(button.dataset.removeAttachment.split(':')[1]);attachmentState[kind].splice(index,1);renderPickedAttachments(kind)})}
function addPickedAttachments(kind,files){const next=[...files].filter(Boolean);if(!next.length)return;attachmentState[kind].push(...next);if(attachmentState[kind].length>10){attachmentState[kind]=attachmentState[kind].slice(0,10);toast('单封邮件最多 10 个附件')}renderPickedAttachments(kind)}
function setupAttachmentPicker(kind,textareaSelector,inputSelector){attachmentState[kind]=[];renderPickedAttachments(kind);const input=$(inputSelector),textarea=$(textareaSelector);if(input)input.onchange=e=>{addPickedAttachments(kind,e.target.files);input.value=''};if(textarea)textarea.addEventListener('paste',event=>{const files=[...(event.clipboardData?.files||[])];if(files.length)addPickedAttachments(kind,files)})}
function messageHtml(m){state.messageBodies[m.id]=m.body;const recipients=m.direction==='outbound'?`<div class="message-recipients"><span>To: ${esc((m.to||[]).join(', '))}</span>${m.cc?.length?`<span>Cc: ${esc(m.cc.join(', '))}</span>`:''}</div>`:'';return `<div class="message ${m.direction}"><div class="customer-avatar">${m.direction==='outbound'?'O':esc(initials(m.sender_name))}</div><div class="message-body"><div class="message-info"><strong>${esc(m.sender_name)}</strong> · ${new Date(m.created_at).toLocaleString('zh-CN')} ${m.direction==='inbound'?`<button class="message-translate" data-translate-message="${esc(m.id)}">译为中文</button>`:deliveryStatusMarkup(m)}</div>${recipients}<div class="bubble">${esc(m.body)}</div>${attachmentLinks(m.attachments)}<div class="message-translation" hidden></div></div></div>`}
openTicket=async function(id){
  const editorEpoch=++replyEditorEpoch,generation=workspaceGeneration,workspace=state.session?.user.workspace_id;
  state.selected=id;renderList();const d=await api('/api/tickets/'+id);const t=d.ticket;
  if(state.selected!==id||editorEpoch!==replyEditorEpoch||generation!==workspaceGeneration||workspace!==state.session?.user.workspace_id)return;
  replyComposerState={ticketId:id,parentMessageId:d.reply_recipients.parent_message_id,mode:'reply',preview:d.reply_recipients};
  $('#detail').classList.add('mobile-open');
  $('#detail').innerHTML=`<div class="detail-head"><div class="detail-head-top"><div><h2>${esc(t.subject)}</h2><div class="ticket-id">${t.id} · ${esc(t.mailbox_name)} &lt;${esc(t.mailbox_email)}&gt;</div></div><div class="detail-actions"><button class="tool-button translate-ticket-button" id="translateTicket">文 译为中文</button><button class="tool-button" id="analyzeTicket">✦ AI 整理</button><button class="tool-button no-reply-button" id="markNoReply">无需回复</button><select class="status-select" id="priority"><option value="normal">普通优先级</option><option value="high">高优先级</option><option value="urgent">紧急</option></select><select class="status-select" id="status"><option value="open">待处理</option><option value="pending">等待客户</option><option value="resolved">已解决</option></select></div></div><div class="contact-strip"><span>客户　<strong>${esc(t.customer_name)}</strong></span><span>邮箱　<strong>${esc(t.customer_email)}</strong></span><span>负责人　<strong>${esc(t.assignee)}</strong></span>${categoryPickerMarkup(t)}</div></div><div id="aiPanel"></div><div class="conversation">${d.messages.map(messageHtml).join('')}</div><div class="reply-box"><div class="reply-top"><div class="reply-mode"><button type="button" class="tool-button selected" data-reply-mode="reply">回复</button><button type="button" class="tool-button" data-reply-mode="reply_all">回复全部</button><button type="button" class="tool-button" id="refreshReplyRecipients">刷新收件人</button></div><label>收件人<input id="replyTo" autocomplete="off" placeholder="多个地址用逗号分隔"></label><label>抄送<input id="replyCc" autocomplete="off" placeholder="可手动添加"></label><small id="replyRecipientHint"></small></div><textarea id="replyText" dir="auto" placeholder="可输入正文，也可以直接粘贴截图/文件作为附件…"></textarea><div class="attachment-picker"><input id="replyAttachmentInput" type="file" multiple hidden><button type="button" class="tool-button" id="replyAttachmentButton">📎 上传附件</button><div id="replyAttachmentList" class="picked-attachments"></div></div><div class="reply-foot"><div class="ai-tools"><button class="tool-button suggest-button" id="suggestReply">✦ AI 建议回复</button><button class="tool-button" data-translate="en">中 → 英文</button><button class="tool-button" data-translate="fa">中 → 波斯语</button><button class="tool-button" data-translate="ru">中 → 俄语</button></div><label><input type="checkbox" id="closeAfter"> 发送并解决</label><button class="send" id="sendReply">发送回复</button></div></div>`;
  applyReplyMode('reply');document.querySelectorAll('[data-reply-mode]').forEach(button=>button.onclick=()=>applyReplyMode(button.dataset.replyMode));$('#refreshReplyRecipients').onclick=()=>refreshReplyRecipients(id);
  $('#status').value=t.status;$('#priority').value=t.priority;$('#status').onchange=e=>patchTicket(id,{status:e.target.value});$('#priority').onchange=e=>patchTicket(id,{priority:e.target.value});
  const trigger=$('#ticketCategoryTrigger'),popover=$('#ticketCategoryPopover'),search=$('#ticketCategorySearch'),create=$('#ticketCategoryCreate');
  trigger.onclick=e=>{e.stopPropagation();popover.hidden=!popover.hidden;trigger.setAttribute('aria-expanded',String(!popover.hidden));if(!popover.hidden)search.focus()};popover.onclick=e=>e.stopPropagation();
  const saveCategory=async value=>{value=value.trim();if(!value)return;trigger.disabled=true;try{await patchTicket(id,{ai_category:value},false);$('#ticketCategoryValue').textContent=value;$('#ticketCategorySource').textContent='人工调整 · AI 已学习';trigger.classList.toggle('spam',value==='疑似垃圾邮件');popover.hidden=true;trigger.setAttribute('aria-expanded','false');toast('标签已保存，AI 会学习本次调整')}finally{trigger.disabled=false}};
  document.querySelectorAll('[data-ticket-category]').forEach(button=>button.onclick=()=>saveCategory(button.dataset.ticketCategory));
  search.oninput=()=>{const value=search.value.trim(),lower=value.toLowerCase();document.querySelectorAll('[data-ticket-category]').forEach(button=>button.hidden=!button.dataset.ticketCategory.toLowerCase().includes(lower));const exists=state.categoryOptions.some(x=>x.toLowerCase()===lower);create.hidden=!value||exists;create.querySelector('span').textContent=value};
  search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();const value=search.value.trim();if(value)saveCategory(value)}if(e.key==='Escape'){popover.hidden=true;trigger.setAttribute('aria-expanded','false')}};
  create.onclick=()=>saveCategory(search.value);$('#markNoReply').onclick=()=>markNoReply(id);$('#replyAttachmentButton').onclick=()=>$('#replyAttachmentInput').click();setupAttachmentPicker('reply','#replyText','#replyAttachmentInput');
  $('#sendReply').onclick=()=>sendReply(id);$('#suggestReply').onclick=()=>suggestReply(id);$('#translateTicket').onclick=()=>translateLatestIncoming($('#translateTicket'));document.querySelectorAll('[data-translate]').forEach(b=>b.onclick=()=>translateReply(b.dataset.translate,b));$('#analyzeTicket').onclick=()=>analyzeTicket(id);
}

state.displayMode=state.displayMode||'mail';
function ensureDisplayModeSwitcher(){
  const actions=$('.header-actions');
  if(!actions)return;
  let switcher=$('.display-mode-switcher');
  if(!switcher){
    switcher=document.createElement('div');
    switcher.className='display-mode-switcher';
    switcher.setAttribute('aria-label','选择工作模式');
    switcher.innerHTML='<button type="button" data-display-mode="mail">邮件模式</button><button type="button" data-display-mode="ticket">工单模式</button>';
    const search=$('.search');
    actions.insertBefore(switcher,search||actions.firstChild);
  }
  if(!switcher.dataset||typeof switcher.querySelectorAll!=='function')return;
  if(switcher.dataset.bound==='1')return;
  switcher.dataset.bound='1';
  switcher.querySelectorAll('[data-display-mode]').forEach(button=>button.onclick=event=>{
    event.preventDefault();
    event.stopPropagation();
    const nextMode=button.dataset.displayMode;
    if(state.displayMode===nextMode){updateDisplayMode();return}
    state.displayMode=nextMode;
    state.mailFolder=nextMode==='mail'?'inbox':'workflow';
    state.status='all';
    state.view='all';
    state.priority='all';
    state.tag='all';
    state.mailbox=nextMode==='mail'?(state.mailboxes?.[0]?.id||'all'):'all';
    listRequestSequence++;
    resetSelectedTicketView();
    updateDisplayMode();
    $('#ticketList').innerHTML='<div class="loading">正在切换视图…</div>';
    void load().catch(()=>toast('视图切换失败，请重试'));
  });
}
function updateDisplayMode(){
  ensureDisplayModeSwitcher();
  document.body.dataset.displayMode=state.displayMode;
  document.querySelectorAll('[data-display-mode]').forEach(button=>button.classList.toggle('active',button.dataset.displayMode===state.displayMode));
  const heading=$('header h1'),subtitle=$('header p');
  updateMailClientNavigation();
  if(state.displayMode==='ticket'){if(heading)heading.textContent='工单视图';if(subtitle)subtitle.textContent='按状态、优先级和分类处理客户事项'}
}
const mailModeRenderList=renderList;
renderList=function(){
  if(state.displayMode!=='ticket'){mailModeRenderList();return}
  const tickets=state.tickets||[];
  if(!tickets.length){$('#ticketList').innerHTML='<div class="empty mail-empty"><span>▣</span><h2>当前没有工单</h2><p>新邮件会自动建立工单。</p></div>';updateDisplayMode();return}
  $('#ticketList').innerHTML=tickets.map(ticket=>`<article class="ticket-card ticket-mode-row ${ticket.id===state.selected?'active':''}" data-ticket-id="${esc(ticket.id)}" role="button" tabindex="0" aria-label="打开工单 ${esc(ticket.subject||'(无主题)')}"><div class="ticket-mode-top"><div class="customer-avatar">${esc(initials(ticket.customer_name||'?'))}</div><div><strong>${esc(ticket.customer_name||'未知客户')}</strong><small>${esc(ticket.customer_email||'')}</small></div><time class="time">${formatTime(ticket.updated_at)}</div><div class="ticket-mode-subject">${esc(ticket.subject||'(无主题)')}</div><div class="ticket-mode-preview">点击打开工单查看邮件正文</div><div class="ticket-mode-meta"><span class="mail-label ${ticket.status}">${esc(statusLabel[ticket.status]||ticket.status)}</span><span class="priority ${ticket.priority}">${esc(priorityLabel[ticket.priority]||'普通')}</span><span>分类：${esc(ticket.ai_category||'待分类')}</span><span>负责人：${esc(ticket.assignee||'未分配')}</span></div></article>`).join('');
  if(state.listHasMore)$('#ticketList').insertAdjacentHTML('beforeend','<div class="mail-list-more"><button type="button" class="tool-button" id="loadMoreTickets">加载更多工单</button><small>已显示当前筛选下的部分工单</small></div>');
  renderLoadMore();
  updateDisplayMode();
};
const mailModeRenderNav=typeof renderNav==='function'?renderNav:null;
renderNav=function(data){if(mailModeRenderNav)mailModeRenderNav(data);updateDisplayMode()};
if(typeof document!=='undefined'&&typeof $==='function')ensureDisplayModeSwitcher();
async function refreshReplyRecipients(id){const anchor=replyComposerState.parentMessageId,editorEpoch=replyEditorEpoch,generation=workspaceGeneration,workspace=state.session?.user.workspace_id;const suffix=`?parent_message_id=${encodeURIComponent(anchor||'')}`;const preview=await api(`/api/tickets/${id}/reply-recipients${suffix}`);if(state.selected!==id||replyComposerState.ticketId!==id||editorEpoch!==replyEditorEpoch||generation!==workspaceGeneration||workspace!==state.session?.user.workspace_id)return;replyComposerState.preview=preview;replyComposerState.parentMessageId=preview.parent_message_id;applyReplyMode(replyComposerState.mode);toast('收件人已刷新')}
function applyReplyMode(mode){replyComposerState.mode=mode;const recipients=replyComposerState.preview?.[mode]||{to:[],cc:[]};$('#replyTo').value=recipients.to.join(', ');$('#replyCc').value=recipients.cc.join(', ');const hint=$('#replyRecipientHint');if(hint)hint.textContent=replyComposerState.preview?.historical_metadata_unavailable?'历史邮件缺少原始 To/Cc/Reply-To 元数据，已安全回退到发件人；可手动添加收件人。':'';if(typeof document!=='undefined')document.querySelectorAll('[data-reply-mode]').forEach(button=>button.classList.toggle('selected',button.dataset.replyMode===mode))}
async function sendReply(id){const body=$('#replyText').value.trim(),to=$('#replyTo').value.trim();if(!body)return toast('请输入回复内容');if(!to)return toast('请填写收件人');const editorEpoch=replyEditorEpoch,workspace=state.session?.user.workspace_id,button=$('#sendReply');button.disabled=true;const form=new FormData();form.append('body',body);form.append('to',to);form.append('cc',$('#replyCc').value.trim());form.append('parent_message_id',replyComposerState.parentMessageId||'');form.append('close_after_send',$('#closeAfter').checked?'true':'false');attachmentState.reply.forEach(file=>form.append('files',file,file.name));let error;try{await api(`/api/tickets/${id}/reply-with-attachments`,{method:'POST',body:form})}catch(caught){error=caught}await finishReplyResult({id,editorEpoch,workspace,queued:!error,error})}
async function markNoReply(id){const button=$('#markNoReply');button.disabled=true;try{await api('/api/tickets/'+id,{method:'PATCH',body:JSON.stringify({status:'resolved',ai_category:'无需回复'})});toast('已标记为无需回复，待处理数量已减少');await load();await openTicket(id)}finally{button.disabled=false}}
function openComposePage(){if(!state.mailboxes?.length)return toast('当前工作区没有可用发件邮箱');const preferred=state.mailbox!=='all'&&state.mailboxes.some(m=>m.id===state.mailbox)?state.mailbox:state.mailboxes[0].id;attachmentState.compose=[];state.selected=null;renderList();$('#detail').classList.add('mobile-open');$('#detail').innerHTML=`<div class="compose-page"><div class="compose-page-head"><div><small>NEW OUTBOUND TICKET</small><h2>写邮件</h2><p>发送新邮件后会自动建立工单，客户回复将回流到这张工单。</p></div><button type="button" class="tool-button" id="cancelCompose">返回工单</button></div><form id="composePageForm" class="compose-form"><label>发件邮箱<select id="composePageMailbox">${state.mailboxes.map(m=>`<option value="${esc(m.id)}" ${m.id===preferred?'selected':''}>${esc(m.name)} &lt;${esc(m.email)}&gt;</option>`).join('')}</select></label><label>收件人<input id="composePageTo" type="text" autocomplete="off" placeholder="name@example.com，可输入多个地址" required></label><div class="compose-recipient-row"><label>抄送<input id="composePageCc" autocomplete="off" placeholder="多个地址用逗号分隔"></label><label>密送<input id="composePageBcc" autocomplete="off" placeholder="多个地址用逗号分隔"></label></div><label>主题<input id="composePageSubject" maxlength="300" placeholder="输入邮件主题" required></label><label>正文<textarea id="composePageBody" maxlength="20000" placeholder="输入正文，也可以直接粘贴截图/文件作为附件…" required></textarea></label><div class="attachment-picker"><input id="composeAttachmentInput" type="file" multiple hidden><button type="button" class="tool-button" id="composeAttachmentButton">📎 上传附件</button><div id="composeAttachmentList" class="picked-attachments"></div></div><div class="compose-ai-tools"><span>AI 辅助</span><button type="button" class="tool-button" data-compose-ai="polish">✦ AI 润色</button><button type="button" class="tool-button" data-compose-ai="en">中 → 英文</button><button type="button" class="tool-button" data-compose-ai="fa">中 → 波斯语</button><button type="button" class="tool-button" data-compose-ai="ru">中 → 俄语</button></div><div id="composePageStatus" class="settings-status"></div><div class="compose-page-actions"><button type="button" class="tool-button" id="cancelComposeBottom">取消</button><button type="submit" class="send" id="sendComposePage">创建工单并发送</button></div></form></div>`;const cancel=()=>{state.selected=null;$('#detail').classList.remove('mobile-open');$('#detail').innerHTML=emptyHtml()};$('#cancelCompose').onclick=cancel;$('#cancelComposeBottom').onclick=cancel;$('#composeAttachmentButton').onclick=()=>$('#composeAttachmentInput').click();setupAttachmentPicker('compose','#composePageBody','#composeAttachmentInput');document.querySelectorAll('[data-compose-ai]').forEach(button=>button.onclick=()=>composeAi(button.dataset.composeAi,button));$('#composePageForm').onsubmit=async event=>{event.preventDefault();const button=$('#sendComposePage');const form=new FormData();for(const [key,selector] of Object.entries({mailbox_id:'#composePageMailbox',to_email:'#composePageTo',cc:'#composePageCc',bcc:'#composePageBcc',subject:'#composePageSubject',body:'#composePageBody'}))form.append(key,$(selector).value.trim());if(!form.get('subject')||!form.get('body'))return;attachmentState.compose.forEach(file=>form.append('files',file,file.name));button.disabled=true;button.textContent='正在加入发送队列…';try{const d=await api('/api/tickets/compose-with-attachments',{method:'POST',body:form});state.status='all';state.selected=d.ticket_id;await load();await openTicket(d.ticket_id);toast(`工单 ${d.ticket_id} 已创建，邮件已进入发送队列`)}catch(e){$('#composePageStatus').textContent=e.message.includes('INVALID_RECIPIENT')?'邮箱地址格式不正确，请检查收件人、抄送或密送':e.message.includes('value is not a valid email')?'收件人邮箱格式不正确':'创建失败，请稍后重试';button.disabled=false;button.textContent='创建工单并发送'}};setTimeout(()=>$('#composePageTo').focus(),0)}
$('#composeButton').onclick=openComposePage;

function openMailboxAdmin() {
  if (!state.session?.user?.is_admin || state.workspaceSwitchPending) return;
  const params = new URLSearchParams({workspace: state.session.user.workspace_id});
  const mailbox = (state.mailboxes || []).find(item => item.id === state.mailbox);
  if (mailbox) params.set('mailbox', mailbox.email);
  window.location.assign('/admin/mailboxes?' + params);
}
async function copyText(text,message){try{if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text);else{const area=document.createElement('textarea');area.value=text;area.setAttribute('readonly','');area.style.position='fixed';area.style.opacity='0';document.body.appendChild(area);area.select();const copied=document.execCommand('copy');area.remove();if(!copied)throw new Error('CLIPBOARD_UNAVAILABLE')}toast(message);return true}catch(error){toast('复制失败，请检查浏览器剪贴板权限');return false}}
$('#mailboxAdminNav').onclick=openMailboxAdmin;

async function openMailboxClientConfig(mailboxId){
  const dialog=$('#mailboxClientConfigDialog');
  if(!dialog||!mailboxId)return;
  dialog.showModal();
  $('#mailboxClientConfigContent').innerHTML='<div class="mail-service-empty"><b>正在读取客户端登录信息…</b>请稍候</div>';
  try{
    const d=await api(`/api/mailboxes/${encodeURIComponent(mailboxId)}/client-config`,{method:'POST'});
    const c=d.config||{},password=d.password||'',imapEncryption=c.imap_ssl?'SSL/TLS':'STARTTLS',smtpEncryption=c.smtp_ssl?'SSL/TLS':'STARTTLS';
    const copyAll=[
      `邮箱：${d.email}`,
      `密码：${password}`,
      `IMAP服务器：${c.imap_host}`,
      `IMAP端口：${c.imap_port}`,
      `IMAP加密：${imapEncryption}`,
      `IMAP用户名：${c.imap_username}`,
      `IMAP文件夹：${c.imap_folder}`,
      `SMTP服务器：${c.smtp_host}`,
      `SMTP端口：${c.smtp_port}`,
      `SMTP加密：${smtpEncryption}`,
      `SMTP用户名：${c.smtp_username}`,
    ].join('\n');
    const field=(label,value,key)=>`<div class="client-config-field"><span>${label}</span><strong>${esc(value)}</strong><button type="button" class="tool-button client-config-copy" data-client-copy="${esc(value)}" data-client-copy-label="${esc(label)}" title="复制${label}">复制</button></div>`;
    $('#mailboxClientConfigContent').innerHTML=`<div class="client-config-head"><div><h3>${esc(d.email)}</h3><p>使用下面的参数登录 Outlook、Foxmail、Apple Mail 等客户端。</p></div><button type="button" class="send" id="mailboxClientCopyAll">一键复制全部信息</button></div><div class="client-config-notice">密码仅向当前授权邮箱返回，复制后请妥善保管。建议客户端优先使用 SSL/TLS。</div><section class="client-config-section"><h3>账户</h3><div class="client-config-fields"><div class="client-config-field"><span>邮箱</span><strong>${esc(d.email)}</strong><button type="button" class="tool-button client-config-copy" data-client-copy="${esc(d.email)}" data-client-copy-label="邮箱">复制</button></div><div class="client-config-field client-config-password"><span>密码</span><div class="client-config-secret"><input id="mailboxClientPassword" type="password" value="${esc(password)}" readonly autocomplete="off"><button type="button" class="tool-button" id="toggleMailboxClientPassword">显示</button></div><button type="button" class="tool-button client-config-copy" data-client-copy="${esc(password)}" data-client-copy-label="密码">复制</button></div></div></section><section class="client-config-section"><h3>IMAP 收件</h3><div class="client-config-fields">${field('服务器',c.imap_host,'imap_host')}${field('端口',c.imap_port,'imap_port')}${field('加密方式',imapEncryption,'imap_ssl')}${field('用户名',c.imap_username,'imap_username')}${field('文件夹',c.imap_folder,'imap_folder')}</div></section><section class="client-config-section"><h3>SMTP 发件</h3><div class="client-config-fields">${field('服务器',c.smtp_host,'smtp_host')}${field('端口',c.smtp_port,'smtp_port')}${field('加密方式',smtpEncryption,'smtp_ssl')}${field('用户名',c.smtp_username,'smtp_username')}</div></section>`;
    $('#mailboxClientCopyAll').onclick=()=>copyText(copyAll,'已复制全部客户端登录信息');
    $('#toggleMailboxClientPassword').onclick=event=>{const input=$('#mailboxClientPassword'),visible=input.type==='text';input.type=visible?'password':'text';event.currentTarget.textContent=visible?'显示':'隐藏'};
    document.querySelectorAll('#mailboxClientConfigContent [data-client-copy]').forEach(button=>button.onclick=()=>copyText(button.dataset.clientCopy,`已复制${button.dataset.clientCopyLabel}`));
  }catch(error){
    const message=String(error?.message||'');
    $('#mailboxClientConfigContent').innerHTML=`<div class="mail-service-error"><b>客户端登录信息读取失败</b>${message.includes('MAILBOX_PASSWORD_NOT_AVAILABLE')?'当前邮箱没有可用密码配置，请联系管理员补充。':'当前账户没有权限查看该邮箱，或服务暂时不可用。'}</div>`;
  }
}
$('#closeMailboxClientConfig').onclick=()=>$('#mailboxClientConfigDialog').close();

// Mail-client presentation layer. It keeps the existing ticket APIs and actions,
// but makes the primary workflow read like an inbox instead of a ticket queue.
state.mailFolder=state.mailFolder||'inbox';
document.title='GeekForest Mail · 企业邮件';

function mailFolderTitle(){return ({inbox:'收件箱',unread:'未读邮件',recent:'最近查看',flagged:'红旗邮件',workflow:'工单视图'})[state.mailFolder]||'收件箱'}
function updateMailClientNavigation(){
  document.querySelectorAll('[data-mail-folder]').forEach(button=>button.classList.toggle('active',button.dataset.mailFolder===state.mailFolder));
  document.querySelectorAll('.workflow-nav').forEach(button=>button.classList.toggle('active',state.mailFolder==='workflow'&&button.dataset.status===state.status));
  const heading=$('header h1'),subtitle=$('header p'),search=$('#search');
  if(heading)heading.textContent=mailFolderTitle();
  if(subtitle)subtitle.textContent=state.mailbox!=='all'?(state.mailboxes?.find(x=>x.id===state.mailbox)?.email||'当前邮箱'):'统一收件箱 · 邮件、附件与回复集中处理';
  if(search)search.placeholder='搜索发件人或主题…';
}
function mailboxFilters(mailbox){return {status:'all',mailbox,tag:'all',q:state.q,view:'all',priority:'all',category:'all',sort:state.sort}}
async function selectMailbox(mailbox,control=null){
  const available=(state.mailboxes||[]).filter(item=>item.enabled);
  if(!available.some(item=>item.id===mailbox))return false;
  if(state.mailbox===mailbox&&!state.selected)return true;
  state.mailbox=mailbox;state.status='all';state.view='all';state.priority='all';state.category='all';state.tag='all';state.mailFolder='inbox';resetSelectedTicketView();
  updateMailboxUrl(true);
  if(control)control.disabled=true;
  $('#ticketList').innerHTML='<div class="loading">正在载入所选邮箱…</div>';
  try{return await load({filters:mailboxFilters(mailbox)})}
  catch(error){toast('邮箱列表加载失败，请重试');return false}
  finally{if(control)control.disabled=false}
}
function resetSelectedTicketView(){
  state.selected=null;
  const detail=$('#detail');
  detail.classList.remove('mobile-open');
  detail.innerHTML=emptyHtml();
  document.body.classList.remove('mobile-detail-visible');
}
function renderNav(d){
  const total=Object.values(d.counts||{}).reduce((a,b)=>a+b,0);
  $('#allCount').textContent=total;
  $('#allTicketCount').textContent=total;
  $('#unreadFolderCount').textContent=d.summary?.unread_messages||0;
  $('#unprocessedMetric').textContent=d.summary?.unprocessed||0;
  $('#unreadMetric').textContent=d.summary?.unread_messages||0;
  ['open','pending','resolved'].forEach(x=>{const node=$(`#${x}Count`);if(node)node.textContent=d.counts?.[x]||0});
  const categories=['all',...(d.category_options||[])];
  $('#categoryChips').innerHTML=categories.map(x=>`<button class="category-chip ${state.category===x?'active':''}" data-category="${esc(x)}">${x==='all'?'✦ 全部':esc(x)} <b>${x==='all'?total:(d.category_counts?.[x]||0)}</b></button>`).join('');
  document.querySelectorAll('[data-category]').forEach(button=>button.onclick=()=>{state.category=button.dataset.category;state.mailFolder='workflow';load()});
  $('#tagNav').innerHTML=(d.tag_options||[]).filter(x=>x!=='未分类').map(tag=>`<button class="nav-item tag-filter ${state.tag===tag?'active':''}" data-tag="${esc(tag)}"><span>🏷</span>${esc(tag)}</button>`).join('');
  const availableMailboxes=(d.mailboxes||[]).filter(mailbox=>mailbox.enabled);
  const quickSwitcher=$('#mailboxQuickSwitcher');
  if(quickSwitcher){
    quickSwitcher.innerHTML=availableMailboxes.map(mailbox=>`<option value="${esc(mailbox.id)}">${esc(mailbox.name)} · ${esc(mailbox.email)}</option>`).join('')||'<option value="">暂无可用邮箱</option>';
    const selected=availableMailboxes.some(mailbox=>mailbox.id===state.mailbox)?state.mailbox:(availableMailboxes[0]?.id||'');
    quickSwitcher.value=selected;
    quickSwitcher.disabled=!availableMailboxes.length;
    quickSwitcher.onchange=event=>{void selectMailbox(event.target.value,quickSwitcher)};
  }
  const selectedMailboxId=availableMailboxes.some(mailbox=>mailbox.id===state.mailbox)?state.mailbox:(quickSwitcher?.value||availableMailboxes[0]?.id||'');
  const clientConfigNav=$('#mailboxClientConfigNav');
  if(clientConfigNav){
    clientConfigNav.hidden=!selectedMailboxId || selectedMailboxId.startsWith('managed-feishu-');
    clientConfigNav.onclick=()=>{if(selectedMailboxId)void openMailboxClientConfig(selectedMailboxId)};
  }
  $('#mailboxNav').innerHTML=availableMailboxes.map(mailbox=>`<div class="mailbox-row ${state.mailbox===mailbox.id?'active':''}"><button class="nav-item mailbox ${state.mailbox===mailbox.id?'active':''}" data-mailbox="${esc(mailbox.id)}" title="${esc(mailbox.email)}"><i class="dot" style="background:${esc(mailbox.color||'#8b84dc')}"></i><span>${esc(mailbox.name)}<small>${esc(mailbox.email)} · ${esc(mailbox.mailbox_tag||'未分类')}</small></span><b>${mailbox.ticket_count||0}</b></button>${state.mailbox===mailbox.id?`<button type="button" class="mailbox-refresh" data-mailbox-refresh aria-label="刷新 ${esc(mailbox.name)} 邮箱列表" title="刷新 ${esc(mailbox.name)} 邮箱列表">↻</button>`:''}</div>`).join('');
  document.querySelectorAll('[data-mailbox]').forEach(button=>button.onclick=()=>{void selectMailbox(button.dataset.mailbox,quickSwitcher)});
  document.querySelectorAll('[data-mailbox-refresh]').forEach(button=>button.onclick=()=>refreshSelectedMailbox(button));
  document.querySelectorAll('[data-tag]').forEach(button=>button.onclick=()=>{state.tag=state.tag===button.dataset.tag?'all':button.dataset.tag;state.mailbox='all';state.mailFolder='workflow';load()});
  updateMailClientNavigation();
}
async function loadMoreTickets(button){
  if(state.listLoadingMore||!state.listHasMore)return false;
  state.listLoadingMore=true;
  if(button){button.disabled=true;button.textContent='正在加载…'}
  try{return await load({append:true,filters:{...currentListFilters(),limit:state.listPageSize||100,offset:state.tickets.length}})}
  catch(error){toast('更多邮件加载失败，请重试');return false}
  finally{state.listLoadingMore=false}
}
function renderLoadMore(){
  const button=$('#loadMoreTickets');
  if(button)button.onclick=()=>{void loadMoreTickets(button)};
}
function renderList(){
  let tickets=state.tickets||[];
  if(state.displayMode!=='ticket'&&state.mailbox==='all'&&state.mailboxes?.length)state.mailbox=state.mailboxes[0].id;
  if(state.displayMode!=='ticket'&&state.mailbox!=='all')tickets=tickets.filter(ticket=>ticket.mailbox_id===state.mailbox);
  if(state.mailFolder==='unread')tickets=tickets.filter(ticket=>ticket.unread);
  if(state.mailFolder==='flagged')tickets=tickets.filter(ticket=>['high','urgent'].includes(ticket.priority));
  if(!tickets.length){
    const message=state.mailFolder==='unread'?'当前没有未读邮件':state.mailFolder==='flagged'?'当前没有红旗邮件':'当前文件夹没有邮件';
    $('#ticketList').innerHTML=`<div class="empty mail-empty"><span>✉</span><h2>${message}</h2><p>新邮件会自动同步到这里。</p></div>`;
    updateMailClientNavigation();
    return;
  }
  $('#ticketList').innerHTML=tickets.map(ticket=>`<article class="ticket-card mail-row ${ticket.id===state.selected?'active':''} ${ticket.unread?'is-unread':''}" data-ticket-id="${esc(ticket.id)}" role="button" tabindex="0" aria-label="打开邮件 ${esc(ticket.subject||'(无主题)')}"><div class="mail-row-avatar">${esc(initials(ticket.customer_name||ticket.customer_email||'?'))}</div><div class="mail-row-main"><div class="mail-row-top"><strong class="mail-sender">${esc(ticket.customer_name||ticket.customer_email||'未知发件人')}</strong>${ticket.unread?'<i class="unread" title="未读"></i>':''}<time class="time">${formatTime(ticket.updated_at)}</time></div><div class="mail-row-subject">${esc(ticket.subject||'(无主题)')}</div><div class="mail-row-preview">点击打开邮件查看正文</div><div class="mail-row-meta"><span class="mail-label ${ticket.status}">${esc(statusLabel[ticket.status]||ticket.status)}</span><span>${esc(ticket.mailbox_name||'')}</span>${ticket.ai_category&&ticket.ai_category!=='待分类'?`<span>✦ ${esc(ticket.ai_category)}</span>`:''}<span class="mail-row-id">${esc(ticket.id)}</span></div></div></article>`).join('')+(state.listHasMore?'<div class="mail-list-more"><button type="button" class="tool-button" id="loadMoreTickets">加载更多邮件</button><small>已显示当前筛选下的部分邮件</small></div>':'');
  renderLoadMore();
}
function emptyHtml(){return '<div class="empty mail-empty"><span>✉</span><h2>选择一封邮件</h2><p>从中间列表选择邮件，右侧查看正文并回复。</p></div>'}

function bindTicketListInteractions(){
  const list=$('#ticketList');
  if(!list||list.dataset.ticketInteractions==='1')return;
  list.dataset.ticketInteractions='1';
  const openFromEvent=event=>{
    const target=event.target;
    const card=typeof target?.closest==='function'?target.closest('[data-ticket-id]'):null;
    if(!card||!list.contains(card))return;
    event.preventDefault();
    void openTicket(card.dataset.ticketId).catch(()=>toast('邮件内容加载失败，请重试'));
  };
  list.addEventListener('click',openFromEvent);
  list.addEventListener('keydown',event=>{
    if(event.key==='Enter'||event.key===' '){openFromEvent(event)}
  });
}
bindTicketListInteractions();

document.querySelectorAll('[data-mail-folder]').forEach(button=>button.onclick=()=>{state.mailFolder=button.dataset.mailFolder;state.status='all';state.view='all';state.priority='all';state.mailbox=state.mailbox||'all';resetSelectedTicketView();void load().catch(()=>toast('邮件列表加载失败，请重试'))});
document.querySelectorAll('[data-mail-unavailable]').forEach(button=>button.onclick=()=>toast('该文件夹需要邮件源提供对应目录，当前暂未接入'));
document.querySelectorAll('[data-status]').forEach(button=>button.addEventListener('click',()=>{state.mailFolder='workflow';updateMailClientNavigation()}));

openTicket=async function(id){
  const editorEpoch=++replyEditorEpoch,generation=workspaceGeneration,workspace=state.session?.user.workspace_id;
  state.selected=id;
  document.querySelectorAll('.ticket-card').forEach(card=>card.classList.toggle('active',card.dataset.id===String(id)));
  $('#detail').classList.add('mobile-open');
  $('#detail').innerHTML='<div class="empty detail-loading"><span>✉</span><h2>正在打开邮件</h2><p>正在载入邮件正文…</p></div>';
  let d;
  try{d=await api('/api/tickets/'+id)}catch(error){
    if(state.selected!==id||editorEpoch!==replyEditorEpoch||generation!==workspaceGeneration||workspace!==state.session?.user.workspace_id)return;
    $('#detail').innerHTML='<div class="empty detail-loading"><span>!</span><h2>邮件内容加载失败</h2><p>请稍后重试或刷新列表。</p></div>';
    toast('邮件内容加载失败，请重试');
    return;
  }
  const ticket=d.ticket;
  if(state.selected!==id||editorEpoch!==replyEditorEpoch||generation!==workspaceGeneration||workspace!==state.session?.user.workspace_id)return;
  replyComposerState={ticketId:id,parentMessageId:d.reply_recipients.parent_message_id,mode:'reply',preview:d.reply_recipients};
  $('#detail').classList.add('mobile-open');
  $('#detail').innerHTML=`<article class="mail-reader"><div class="mail-reader-toolbar"><button type="button" class="reader-icon" title="返回收件箱" aria-label="返回收件箱" id="readerBack">←</button><div class="reader-toolbar-divider"></div><button type="button" class="reader-icon" title="回复" aria-label="回复" onclick="document.querySelector('#replyText')?.focus()">↩</button><button type="button" class="reader-icon" title="转发" aria-label="转发">↪</button><button type="button" class="reader-icon" title="删除" aria-label="删除">⌫</button><button type="button" class="reader-icon" title="更多操作" aria-label="更多操作">•••</button><div class="reader-toolbar-spacer"></div><button class="tool-button" id="translateTicket">文 译为中文</button><button class="tool-button" id="analyzeTicket">✦ AI 整理</button><button class="tool-button archive-button" id="markNoReply">归档</button></div><div class="mail-reader-head"><div class="mail-subject-line"><div class="reader-avatar">${esc(initials(ticket.customer_name||ticket.customer_email||'?'))}</div><div class="mail-subject-copy"><h2>${esc(ticket.subject||'(无主题)')}</h2><div class="mail-labels"><span class="mail-label ${ticket.status}">${esc(statusLabel[ticket.status]||ticket.status)}</span><span>${esc(ticket.mailbox_name||'')}</span><span class="ticket-id">${esc(ticket.id)}</span></div></div><time>${formatTime(ticket.updated_at)}</time></div><div class="mail-address-line"><strong>${esc(ticket.customer_name||'未知发件人')}</strong><span>&lt;${esc(ticket.customer_email||'')}&gt;</span><span class="address-caption">发给 ${esc(ticket.mailbox_email||'')}</span></div><div class="reader-ticket-tools"><label>状态<select class="status-select" id="status"><option value="open">待处理</option><option value="pending">等待回复</option><option value="resolved">已解决</option></select></label><label>优先级<select class="status-select" id="priority"><option value="normal">普通</option><option value="high">高</option><option value="urgent">紧急</option></select></label>${categoryPickerMarkup(ticket)}</div></div><div id="aiPanel"></div><div class="conversation">${d.messages.map(messageHtml).join('')}</div><div class="reply-box"><div class="reply-top"><div class="reply-mode"><button type="button" class="tool-button selected" data-reply-mode="reply">回复</button><button type="button" class="tool-button" data-reply-mode="reply_all">回复全部</button><button type="button" class="tool-button" id="refreshReplyRecipients">刷新收件人</button></div><label>收件人<input id="replyTo" autocomplete="off" placeholder="多个地址用逗号分隔"></label><label>抄送<input id="replyCc" autocomplete="off" placeholder="可手动添加"></label><small id="replyRecipientHint"></small></div><textarea id="replyText" dir="auto" placeholder="写下回复…"></textarea><div class="attachment-picker"><input id="replyAttachmentInput" type="file" multiple hidden><button type="button" class="tool-button" id="replyAttachmentButton">📎 添加附件</button><div id="replyAttachmentList" class="picked-attachments"></div></div><div class="reply-foot"><div class="ai-tools"><button class="tool-button suggest-button" id="suggestReply">✦ AI 建议回复</button><button class="tool-button" data-translate="en">中 → 英文</button><button class="tool-button" data-translate="fa">中 → 波斯语</button><button class="tool-button" data-translate="ru">中 → 俄语</button></div><label><input type="checkbox" id="closeAfter"> 发送并归档</label><button class="send" id="sendReply">发送回复</button></div></div></article>`;
  $('#readerBack').onclick=()=>{$('#detail').classList.remove('mobile-open');state.selected=null;$('#detail').innerHTML=emptyHtml();document.body.classList.remove('mobile-detail-visible')};
  applyReplyMode('reply');document.querySelectorAll('[data-reply-mode]').forEach(button=>button.onclick=()=>applyReplyMode(button.dataset.replyMode));$('#refreshReplyRecipients').onclick=()=>refreshReplyRecipients(id);
  $('#status').value=ticket.status;$('#priority').value=ticket.priority;$('#status').onchange=e=>patchTicket(id,{status:e.target.value});$('#priority').onchange=e=>patchTicket(id,{priority:e.target.value});
  const trigger=$('#ticketCategoryTrigger'),popover=$('#ticketCategoryPopover'),search=$('#ticketCategorySearch'),create=$('#ticketCategoryCreate');
  trigger.onclick=e=>{e.stopPropagation();popover.hidden=!popover.hidden;trigger.setAttribute('aria-expanded',String(!popover.hidden));if(!popover.hidden)search.focus()};popover.onclick=e=>e.stopPropagation();
  const saveCategory=async value=>{value=value.trim();if(!value)return;trigger.disabled=true;try{await patchTicket(id,{ai_category:value},false);$('#ticketCategoryValue').textContent=value;$('#ticketCategorySource').textContent='人工调整 · AI 已学习';trigger.classList.toggle('spam',value==='疑似垃圾邮件');popover.hidden=true;trigger.setAttribute('aria-expanded','false');toast('标签已保存，AI 会学习本次调整')}finally{trigger.disabled=false}};
  document.querySelectorAll('[data-ticket-category]').forEach(button=>button.onclick=()=>saveCategory(button.dataset.ticketCategory));
  search.oninput=()=>{const value=search.value.trim(),lower=value.toLowerCase();document.querySelectorAll('[data-ticket-category]').forEach(button=>button.hidden=!button.dataset.ticketCategory.toLowerCase().includes(lower));const exists=state.categoryOptions.some(x=>x.toLowerCase()===lower);create.hidden=!value||exists;create.querySelector('span').textContent=value};
  search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();const value=search.value.trim();if(value)saveCategory(value)}if(e.key==='Escape'){popover.hidden=true;trigger.setAttribute('aria-expanded','false')}};create.onclick=()=>saveCategory(search.value);
  $('#markNoReply').onclick=()=>markNoReply(id);$('#replyAttachmentButton').onclick=()=>$('#replyAttachmentInput').click();setupAttachmentPicker('reply','#replyText','#replyAttachmentInput');$('#sendReply').onclick=()=>sendReply(id);$('#suggestReply').onclick=()=>suggestReply(id);$('#translateTicket').onclick=()=>translateLatestIncoming($('#translateTicket'));document.querySelectorAll('[data-translate]').forEach(button=>button.onclick=()=>translateReply(button.dataset.translate,button));$('#analyzeTicket').onclick=()=>analyzeTicket(id);
}
