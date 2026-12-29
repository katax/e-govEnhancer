// 検索画面と設定画面を同時に開いても、案内はこの端末で一度だけ表示する。
navigator.locks.request('welcomeVideo', async () => {
  const { welcomeVideoShown } = await chrome.storage.local.get('welcomeVideoShown');
  if (welcomeVideoShown) return;

  const videos = [
    ['7sQ6ty08R8A', '統合版を再生', '10:13'],
    ['ENDZBHqQheM', 'メイン画面の使い方', '2:09'],
    ['lXzLpRQEcI8', '法文を見やすくする', '4:43'],
    ['a3rjOOIwnpU', '法令をスムーズに閲覧する', '3:41'],
  ];
  document.body.insertAdjacentHTML('beforeend', `
    <dialog id="welcomeVideo" aria-labelledby="welcomeTitle" aria-describedby="welcomeHint">
      <form method="dialog">
        <div class="guide-banner">
          <button type="button" class="guide-close" aria-label="閉じる" autofocus>×</button>
          <p>YouTube ガイド</p>
          <h2 id="welcomeTitle">使い方を動画で見る</h2>
          <button class="guide-play" value="0">
            <span aria-hidden="true"></span>${videos[0][1]}<small>${videos[0][2]}</small>
          </button>
        </div>
        <div class="guide-list">
          <h3>セクション別に見る</h3>
          ${videos.slice(1).map(([, title, duration], i) => `
            <button value="${i + 1}">
              <span aria-hidden="true">0${i + 1}</span>${title}<small>${duration}</small>
            </button>
          `).join('')}
        </div>
        <p id="welcomeHint">オプション画面からいつでも視聴できます。</p>
        <button class="guide-skip" value="skip">今は見ない</button>
      </form>
    </dialog>
  `);
  const dialog = document.getElementById('welcomeVideo');
  dialog.querySelector('.guide-close').onclick = () => dialog.close();
  const blockShortcuts = event => event.stopPropagation();
  window.addEventListener('keydown', blockShortcuts, true);
  dialog.addEventListener('close', () => {
    window.removeEventListener('keydown', blockShortcuts, true);
    const video = videos[dialog.returnValue];
    if (video) {
      chrome.tabs.create({ url: 'https://youtu.be/' + video[0] });
    }
    dialog.remove();
  }, { once: true });
  dialog.showModal();
  await chrome.storage.local.set({ welcomeVideoShown: true });
}).catch(console.error);
