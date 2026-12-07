import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Switch } from './Switch';

/**
 * The switch's reveal on keyboard focus inside a scrolling table card. jsdom has no layout, so the geometry is given
 * here (card visible from 17 to 373 px, 1px border): these tests check the decision and the arithmetic; the real
 * geometry is measured in Chrome (tools/switch-check, outside the repository).
 */
afterEach(() => vi.restoreAllMocks());

function setup({
  inCard = true,
  dir = 'ltr',
  box = [355, 403] as [number, number],
  keyboard = true,
}: {
  inCard?: boolean;
  dir?: 'ltr' | 'rtl';
  box?: [number, number];
  keyboard?: boolean | 'unsupported';
} = {}) {
  const onChange = vi.fn();
  const element = <Switch checked label="Active: Punctuality" onChange={onChange} />;
  render(
    inCard ? (
      <div dir={dir} className="ims-table-card" data-testid="card">
        {element}
      </div>
    ) : (
      <div dir={dir}>{element}</div>
    ),
  );
  const control = screen.getByRole('switch');
  const card = control.closest<HTMLElement>('.ims-table-card');
  if (card) {
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({ left: 16 } as DOMRect);
    Object.defineProperty(card, 'clientLeft', { value: 1 });
    Object.defineProperty(card, 'clientWidth', { value: 356 });
  }
  vi.spyOn(control, 'getBoundingClientRect').mockReturnValue({
    left: box[0],
    right: box[1],
  } as DOMRect);
  const matches = control.matches.bind(control);
  vi.spyOn(control, 'matches').mockImplementation((selector: string) => {
    if (selector !== ':focus-visible') return matches(selector);
    if (keyboard === 'unsupported') throw new SyntaxError('unknown pseudo-class');
    return keyboard;
  });
  return { control, card, onChange };
}

describe('Switch: keyboard focus inside a scrolling table card', () => {
  it('reveals a switch cut at the end side: the card scrolls just enough for the switch and its ring', () => {
    const { control, card, onChange } = setup({ box: [355, 403] });
    fireEvent.focus(control);
    // visible end 373 − ring 4 = 369; the switch ends at 403 → 34px.
    expect(card!.scrollLeft).toBe(34);
    expect(onChange).not.toHaveBeenCalled();
    expect(control).toHaveAttribute('aria-checked', 'true');
  });

  it('reveals a switch cut at the start side (RTL table: content overflows to the left)', () => {
    const { control, card } = setup({ dir: 'rtl', box: [-18, 30] });
    card!.scrollLeft = 0;
    fireEvent.focus(control);
    // visible start 17 + ring 4 = 21; the switch starts at −18 → 39px towards the start.
    expect(card!.scrollLeft).toBe(-39);
  });

  it('does not scroll when the switch is already fully visible', () => {
    const { control, card } = setup({ box: [200, 248] });
    card!.scrollLeft = 5;
    fireEvent.focus(control);
    expect(card!.scrollLeft).toBe(5);
  });

  it('does not scroll for pointer focus (no :focus-visible), nor where :focus-visible is unknown', () => {
    const pointer = setup({ keyboard: false });
    fireEvent.focus(pointer.control);
    expect(pointer.card!.scrollLeft).toBe(0);
    document.body.innerHTML = '';
    const old = setup({ keyboard: 'unsupported' });
    expect(() => fireEvent.focus(old.control)).not.toThrow();
    expect(old.card!.scrollLeft).toBe(0);
  });

  it('does nothing outside a table card (e.g. the trainee certificate panel)', () => {
    const { control } = setup({ inCard: false });
    const wrapper = control.parentElement!;
    expect(() => fireEvent.focus(control)).not.toThrow();
    expect(control.getBoundingClientRect).not.toHaveBeenCalled();
    expect(wrapper.scrollLeft).toBe(0);
  });

  it('rendering alone neither scrolls nor changes the value; Space still toggles once, as before', async () => {
    const { control, card, onChange } = setup();
    expect(card!.scrollLeft).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    control.focus();
    await userEvent.setup().keyboard(' ');
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
