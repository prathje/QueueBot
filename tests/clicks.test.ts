import { CLICK_TURN_MS, CLICK_WAIT_MS, Clicks } from '../src/utils/clicks';
import { claimInteraction, isClaimed } from '../src/utils/interactions';

beforeEach(() => jest.useFakeTimers({ now: 0 }));
afterEach(() => jest.useRealTimers());

it('the turns come in the order of arrival, whoever is acknowledged first', async () => {
  const clicks = new Clicks();
  const order: string[] = [];
  const [a, b, c] = ['a', 'b', 'c'].map((name) => {
    const place = clicks.arrive(Date.now());
    void place.turn.then(() => order.push(name));
    return place;
  });
  c.leave();
  b.leave();
  await jest.advanceTimersByTimeAsync(10);
  expect(order).toEqual(['a']);
  a.leave();
  await jest.advanceTimersByTimeAsync(10);
  expect(order).toEqual(['a', 'b', 'c']);
});

it('an acknowledgement that hangs holds the next click up for a moment only', async () => {
  const clicks = new Clicks();
  clicks.arrive(0);
  const turn = jest.fn();
  void clicks.arrive(0).turn.then(turn);
  await jest.advanceTimersByTimeAsync(CLICK_TURN_MS - 1);
  expect(turn).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(turn).toHaveBeenCalled();
});

it('a deadline waits for the clicks from before it, not for later ones, and not for ever', async () => {
  const clicks = new Clicks();
  const before = clicks.arrive(900);
  clicks.arrive(1000);
  const settled = jest.fn();
  await jest.advanceTimersByTimeAsync(1100);
  expect(clicks.waiting(1000, Date.now())).toBe(true);
  void clicks.settled(1000, Date.now).then(settled);
  await jest.advanceTimersByTimeAsync(100);
  expect(settled).not.toHaveBeenCalled();
  before.done();
  await jest.advanceTimersByTimeAsync(0);
  expect(settled).toHaveBeenCalled();

  clicks.arrive(1500);
  const given = jest.fn();
  void clicks.settled(2000, Date.now).then(given);
  await jest.advanceTimersByTimeAsync(2000 + CLICK_WAIT_MS - Date.now() - 1);
  expect(given).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(2);
  expect(given).toHaveBeenCalled();
});

it('an interaction is claimed or not', () => {
  const [mine, nobodys] = [{}, {}];
  claimInteraction(mine);
  expect([isClaimed(mine), isClaimed(nobodys)]).toEqual([true, false]);
});
