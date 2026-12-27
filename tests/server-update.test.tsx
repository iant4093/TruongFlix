import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ServerUpdate } from '../src/remote/ServerActivity';

afterEach(cleanup);

it.each([
  ['windows', 'TruongFlix-Server-Windows-x64.zip'],
  ['macos', 'TruongFlix-Server-macOS-arm64.zip'],
  ['linux', 'TruongFlix-Server.tar.gz'],
])('links to the server host package for %s, independent of the browser platform', (os, file) => {
  const { rerender } = render(<ServerUpdate />);
  expect(screen.queryByRole('status')).toBeNull();
  rerender(<ServerUpdate update={['4.0.7-dev', os]} />);
  expect(screen.queryByRole('status')).toBeNull();
  rerender(<ServerUpdate update={['4.0.7', os]} />);
  expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe(
    'https://github.com/iant4093/TruongFlix/releases/download/v4.0.7/' + file
  );
  expect(screen.getByRole('link', { name: 'Release notes' }).getAttribute('href')).toMatch(/\/tag\/v4.0.7$/);
});
