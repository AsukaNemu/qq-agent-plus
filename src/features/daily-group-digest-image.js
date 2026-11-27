const WIDTH = 1000;
const MARGIN = 48;
const CARD = WIDTH - MARGIN * 2;
const GAP = 18;
const TOP = 270;
const FOOTER = 78;
const MAX_HEIGHT = 1660;
const FONT_FAMILIES = ['PingFang SC', 'Heiti SC', 'Noto Sans CJK SC', 'Noto Sans SC', 'WenQuanYi Zen Hei', 'Microsoft YaHei'];
const FONT = FONT_FAMILIES.map((name) => JSON.stringify(name)).join(', ') + ', sans-serif';
const GRAPHEMES = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const NUMBER = new Intl.NumberFormat('zh-CN');
const COLORS = {
  background: '#eeeee6',
  paper: '#fcfcf8',
  ink: '#202c23',
  secondary: '#546257',
  border: '#dce0d6',
  accent: '#307050',
  header: '#21362a',
  headerText: '#f5f5ed',
  headerSecondary: '#c8decf'
};

function font(ctx, size, bold = false) {
  ctx.font = `${bold ? 'bold' : 'normal'} ${size}px ${FONT}`;
}

function wrap(ctx, text, width) {
  const lines = [];
  let line = '';
  for (const { segment } of GRAPHEMES.segment(text)) {
    if (line && ctx.measureText(line + segment).width > width) {
      lines.push(line);
      line = '';
    }
    line += segment;
  }
  if (line) lines.push(line);
  return lines;
}

function layout(ctx, group) {
  const count = group.count ? `${NUMBER.format(group.count)} 条` : '无归档';
  font(ctx, 23);
  const countWidth = ctx.measureText(count).width;
  font(ctx, 32, true);
  const title = wrap(ctx, group.name, CARD - 96 - countWidth);
  font(ctx, 30);
  const details = group.bullets.length
    ? group.bullets.map((item) => wrap(ctx, item, CARD - 100))
    : [];
  const height = 40 + title.length * 42
    + (details.length ? 5 + details.reduce((total, lines) => total + lines.length * 42 + 9, 0) : 0)
    + (!details.length && group.note ? 35 : 0);
  return { title, details, height, count, note: group.note };
}

function drawCard(ctx, card, y) {
  ctx.beginPath();
  ctx.roundRect(MARGIN, y, CARD, card.height, 18);
  ctx.fillStyle = COLORS.paper;
  ctx.fill();
  ctx.strokeStyle = COLORS.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'right';
  font(ctx, 23);
  ctx.fillStyle = COLORS.secondary;
  ctx.fillText(card.count, WIDTH - MARGIN - 26, y + 42);
  ctx.textAlign = 'left';
  font(ctx, 32, true);
  ctx.fillStyle = COLORS.ink;
  for (const [index, line] of card.title.entries()) ctx.fillText(line, MARGIN + 26, y + 44 + index * 42);

  let row = y + 43 + card.title.length * 42;
  if (!card.details.length && card.note) {
    font(ctx, 26);
    ctx.fillStyle = COLORS.secondary;
    ctx.fillText(card.note, MARGIN + 26, row - 7);
  }
  font(ctx, 30);
  for (const lines of card.details) {
    ctx.fillStyle = COLORS.accent;
    ctx.beginPath();
    ctx.arc(MARGIN + 32, row - 10, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = COLORS.ink;
    for (const line of lines) {
      ctx.fillText(line, MARGIN + 53, row);
      row += 42;
    }
    row += 9;
  }
}

function drawHeader(ctx, date, groups) {
  ctx.fillStyle = COLORS.header;
  ctx.fillRect(0, 0, WIDTH, TOP - 25);
  ctx.fillStyle = COLORS.headerText;
  font(ctx, 62, true);
  ctx.fillText('群聊日报', MARGIN, 102);
  ctx.textAlign = 'right';
  font(ctx, 32, true);
  ctx.fillText(date.replaceAll('-', '.'), WIDTH - MARGIN, 79);
  ctx.fillStyle = COLORS.headerSecondary;
  font(ctx, 25);
  ctx.fillText('北京时间 · 00:00–24:00', WIDTH - MARGIN, 117);
  ctx.textAlign = 'left';
  ctx.strokeStyle = '#577362';
  ctx.beginPath();
  ctx.moveTo(MARGIN, 151);
  ctx.lineTo(WIDTH - MARGIN, 151);
  ctx.stroke();

  const active = groups.filter(({ count }) => count > 0).length;
  const total = groups.reduce((sum, { count }) => sum + count, 0);
  const stats = [[groups.length, '个群'], [active, '个群有消息'], [total, '条归档消息']];
  for (const [index, [value, label]] of stats.entries()) {
    const x = MARGIN + index * (CARD / stats.length);
    ctx.fillStyle = COLORS.headerText;
    font(ctx, 34, true);
    const amount = NUMBER.format(value);
    ctx.fillText(amount, x, 207);
    const width = ctx.measureText(amount).width;
    ctx.fillStyle = COLORS.headerSecondary;
    font(ctx, 24);
    ctx.fillText(label, x + width + 12, 206);
  }
}

export async function createDailyGroupDigestRenderer() {
  const { createCanvas, GlobalFonts } = await import('@napi-rs/canvas');
  if (!FONT_FAMILIES.some((name) => GlobalFonts.has(name))) throw new Error('缺少群聊日报所需的中文字体');
  return (report) => render(createCanvas, report);
}

function render(createCanvas, { date, groups }) {
  const measure = createCanvas(1, 1).getContext('2d');
  const cards = groups.length ? groups.map((group) => layout(measure, group))
    : [layout(measure, { name: '当前没有已加入的群', count: 0, bullets: [] })];
  const pages = [];
  let page = { cards: [], height: TOP + FOOTER };
  for (const card of cards) {
    const gap = page.cards.length ? GAP : 0;
    if (page.cards.length && page.height + gap + card.height > MAX_HEIGHT) {
      pages.push(page);
      page = { cards: [], height: TOP + FOOTER };
    }
    if (page.cards.length) page.height += GAP;
    page.cards.push(card);
    page.height += card.height;
  }
  pages.push(page);

  return pages.map(({ cards: items, height }, index) => {
    const canvas = createCanvas(WIDTH, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, WIDTH, height);
    drawHeader(ctx, date, groups);
    let y = TOP;
    for (const card of items) {
      drawCard(ctx, card, y);
      y += card.height + GAP;
    }
    font(ctx, 24);
    ctx.fillStyle = COLORS.secondary;
    ctx.fillText('RInBot', MARGIN, height - 29);
    ctx.textAlign = 'right';
    ctx.fillText(`${index + 1} / ${pages.length}`, WIDTH - MARGIN, height - 29);
    return canvas.toBuffer('image/png');
  });
}
