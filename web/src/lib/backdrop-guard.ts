/**
 * 遮罩误关守卫（全局装一次）。
 *
 * 浏览器在「按下」和「松开」落在不同元素上时，会把 click 派发到两者的最近公共祖先：
 * 在弹窗里选中一段文字（编码、路径、文件名最容易想复制），鼠标稍微拖到卡片外面再松手，
 * click 就落到 `.modal-backdrop` 上，弹窗被当成「点了外面」直接关掉 —— 手上的输入白填。
 *
 * 所有弹层的关闭逻辑都写在遮罩的 onClick 上，逐个改二十个文件既啰嗦又容易漏，
 * 所以在捕获阶段统一挡掉这种跨元素 click：按下时在卡片里 → 这次 click 不算点外面。
 *
 * 真正的「点空白处关掉」不受影响：按下和松开都在遮罩上时才放行。
 */
const CARD_SELECTOR = '.modal-card';
const BACKDROP_CLASS = 'modal-backdrop';

export function installBackdropGuard(): () => void {
  let downInsideCard = false;

  const onPointerDown = (e: MouseEvent) => {
    const target = e.target as Element | null;
    downInsideCard = !!target?.closest?.(CARD_SELECTOR);
  };

  const onClick = (e: MouseEvent) => {
    const target = e.target as Element | null;
    const onBackdrop = !!target?.classList?.contains?.(BACKDROP_CLASS);
    const startedInCard = downInsideCard;
    downInsideCard = false;
    // 只处理「click 正落在遮罩上」的情况；按下时在卡片里就吃掉这次事件，
    // 让 React 的 onClick 收不到，弹层自然不关。
    if (!onBackdrop || !startedInCard) return;
    e.stopPropagation();
    e.preventDefault();
  };

  document.addEventListener('mousedown', onPointerDown, true);
  document.addEventListener('click', onClick, true);
  return () => {
    document.removeEventListener('mousedown', onPointerDown, true);
    document.removeEventListener('click', onClick, true);
  };
}
