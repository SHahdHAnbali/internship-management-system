import { demoActive, previewActive } from './mode';

describe('Admin Preview Mode flag', () => {
  it('is off outside the admin-preview dev server', () => {
    expect(import.meta.env.MODE).not.toBe('admin-preview');
    expect(previewActive).toBe(false);
  });

  it('leaves the Interactive Admin Demo off outside the demo build', () => {
    expect(import.meta.env.MODE).not.toBe('demo');
    expect(demoActive).toBe(false);
  });
});
