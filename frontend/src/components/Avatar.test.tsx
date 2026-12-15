import { fireEvent, render } from '@testing-library/react';
import { Avatar } from './Avatar';
import { initials } from './initials';

const ZWNJ = '‌';

describe('initials', () => {
  it.each([
    ['Sara Haddad', 'SH'],
    ['sara haddad', 'SH'],
    ['  Abdulrahman   Mohammad Khaled Jaber ', 'AJ'], // first and last
    ['Sara', 'S'],
    ['(Sara) Haddad', 'SH'],
    ['سارة حداد', `س${ZWNJ}ح`], // kept apart: Arabic letters would join into a word
    ['lina.s@mail.example', 'L'],
    ['  ', ''],
    ['***', ''],
  ])('%s → %s', (name, expected) => expect(initials(name)).toBe(expected));
});

describe('Avatar', () => {
  const picture = (root: HTMLElement) => root.querySelector('img');

  it('without a picture: the initials in a fixed circle, and nothing is requested', () => {
    const { container } = render(<Avatar name="Sara Haddad" />);
    expect(container).toHaveTextContent('SH');
    expect(picture(container)).toBeNull();
    expect(container.firstElementChild).toHaveClass('size-9', 'rounded-full', 'flex-none');
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true'); // the name is beside it
  });

  it('the picture comes from the own API, over the initials, and shows only once loaded', () => {
    const { container } = render(<Avatar name="Sara Haddad" picture="0123456789abcdef" />);
    const img = picture(container)!;
    expect(img).toHaveAttribute('src', '/api/auth/me/picture?v=0123456789abcdef');
    expect(img).toHaveAttribute('alt', '');
    expect(container).toHaveTextContent('SH');
    expect(img).toHaveClass('absolute', 'opacity-0'); // no broken image, no layout shift
    fireEvent.load(img);
    expect(picture(container)).not.toHaveClass('opacity-0');
  });

  it('a picture that fails to load leaves the initials', () => {
    const { container } = render(<Avatar name="Sara Haddad" picture="a" />);
    fireEvent.error(picture(container)!);
    expect(picture(container)).toBeNull();
    expect(container).toHaveTextContent('SH');
  });

  it('another account starts again: never the previous picture, nor its failure', () => {
    const { container, rerender } = render(<Avatar name="Sara Haddad" picture="a" />);
    fireEvent.load(picture(container)!);
    rerender(<Avatar name="Omar Khalil" picture="b" />);
    expect(picture(container)).toHaveAttribute('src', '/api/auth/me/picture?v=b');
    expect(picture(container)).toHaveClass('opacity-0');
    fireEvent.error(picture(container)!);
    rerender(<Avatar name="Lina Saleh" picture="c" />);
    expect(picture(container)).toHaveAttribute('src', '/api/auth/me/picture?v=c');
    rerender(<Avatar name="Lina Saleh" />);
    expect(picture(container)).toBeNull();
  });
});
