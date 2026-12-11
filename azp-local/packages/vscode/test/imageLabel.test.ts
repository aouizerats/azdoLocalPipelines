import { describe, expect, it } from 'vitest';
import { imageLabel } from '../src/imageLabel';

describe('imageLabel', () => {
  it.each([
    ['registry.example.com:5000/team/backend:tag', 'backend'],
    ['registry.example.com/team/backend@sha256:abc123', 'backend'],
    ['team/backend:tag@sha256:abc123', 'backend'],
    ['backend:latest', 'backend'],
    ['backend', 'backend'],
    ['host (not isolated)', 'host (not isolated)'],
    ["$[ variables['BACKEND_BUILDER_IMAGE'] ]", 'Image pending'],
    ['$(REGISTRY)/backend:$(TAG)', 'Image pending'],
    ['${{ variables.image }}', 'Image pending'],
  ])('displays %s as %s', (reference, expected) => {
    expect(imageLabel(reference)).toBe(expected);
  });
});
