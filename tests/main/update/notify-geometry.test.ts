import { expect, it } from 'vitest';
import { notifyCardRect } from '../../../src/main/geometry';

const area = { x: 0, y: 0, width: 1600, height: 960 };
const gear = { x: 410, y: 12, width: 32, height: 32 };

it.each([
  { edge: 'right', dockX: 1504, x: 1208 },
  { edge: 'left', dockX: 8, x: 104 },
  { edge: null, dockX: 300, x: 396 },
  { edge: null, dockX: 1100, x: 804 },
] as const)('竖条 $edge 在 $dockX，朝内或朝空间大的一侧，底部对齐', ({ edge, dockX, x }) => {
  const dock = { x: dockX, y: 180, width: 88, height: 500 };
  expect(notifyCardRect('right', dock, null, 160, area, edge)).toEqual({ x, y: 520, width: 288, height: 160 });
});

it.each([
  { edge: 'top', dockY: 8, y: 72 },
  { edge: 'bottom', dockY: 896, y: 728 },
  { edge: null, dockY: 200, y: 264 },
  { edge: null, dockY: 700, y: 532 },
] as const)('横条 $edge 在 $dockY，齿轮右边加 12，尚未报告则对齐右端', ({ edge, dockY, y }) => {
  const dock = { x: 500, y: dockY, width: 500, height: 56 };
  expect(notifyCardRect('top', dock, gear, 160, area, edge)).toEqual({ x: 666, y, width: 288, height: 160 });
  expect(notifyCardRect('top', dock, null, 160, area, edge)).toEqual({ x: 712, y, width: 288, height: 160 });
});

it('停靠右侧对齐工作区底减 8，停靠顶部对齐齿轮', () => {
  const right = { x: 1512, y: 0, width: 88, height: 1000 };
  expect(notifyCardRect('right', right, gear, 160, area)).toEqual({ x: 1216, y: 792, width: 288, height: 160 });
  const top = { x: 0, y: 0, width: 1600, height: 56 };
  expect(notifyCardRect('top', top, gear, 160, area)).toEqual({ x: 166, y: 64, width: 288, height: 160 });
});

it('有负坐标和系统栏的副屏，四边各留 8', () => {
  const secondary = { x: -1200, y: -480, width: 1200, height: 800 };
  const dock = { x: -1200, y: -480, width: 88, height: 120 };
  expect(notifyCardRect('right', dock, null, 160, secondary, 'left')).toMatchObject({ x: -1104, y: -472 });
  expect(notifyCardRect('top', dock, null, 160, secondary, 'top')).toMatchObject({ x: -1192 });
  const end = { ...dock, x: -88, y: 200 };
  expect(notifyCardRect('top', end, null, 160, secondary, 'bottom')).toMatchObject({ x: -296 });
  expect(notifyCardRect('right', end, null, 160, secondary, 'right')).toMatchObject({ y: 152 });
});
