import { describe, it, expect } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GenerateReferencePostDto } from '@gitroom/nestjs-libraries/engage/dtos/engage.dto';
import { CONTROLLED_REPLY_PLATFORMS } from '@gitroom/nestjs-libraries/extension/controlled-platforms';

// `targetPlatform` turns reference-post generation from a→a into a→any: the
// opportunity stays the reference, this names the platform the post is WRITTEN
// FOR. The DTO is the boundary that keeps that value inside the vocabulary the
// rest of engage speaks.
describe('GenerateReferencePostDto targetPlatform', () => {
  function validate(body: Record<string, unknown>) {
    const dto = plainToInstance(GenerateReferencePostDto, {
      strategy: 'EXPERT_ANSWER',
      brandStrength: 1,
      ...body,
    });
    return validateSync(dto as object);
  }

  it('accepts platforms with text-generation rules', () => {
    for (const platform of CONTROLLED_REPLY_PLATFORMS) {
      expect(validate({ targetPlatform: platform })).toHaveLength(0);
    }
  });

  it('uses the shared platform capability list', () => {
    const errors = validate({ targetPlatform: 'x' });
    expect(errors).toHaveLength(0);
    expect(CONTROLLED_REPLY_PLATFORMS).toContain('x');
  });

  it('rejects scan-only and other unsupported reference-post targets', () => {
    for (const platform of ['youtube', 'facebook', 'mastodon', 'not-a-platform', '']) {
      const errors = validate({ targetPlatform: platform });
      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe('targetPlatform');
    }
  });

  it('rejects a non-string', () => {
    const errors = validate({ targetPlatform: 5 });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('targetPlatform');
  });

  // Backwards compatibility: every existing client omits it, and must keep
  // getting a post written for the opportunity's own platform.
  it('leaves the field optional', () => {
    expect(validate({})).toHaveLength(0);
    expect(validate({ targetPlatform: undefined })).toHaveLength(0);
  });
});

// `targetChannel` is what makes a reddit post reachable from a NON-reddit
// opportunity: nothing in an X or LinkedIn opportunity implies a community, so
// the caller names one or the request is refused. The DTO's job is to reject a
// name Reddit itself could never accept, before it reaches the provider.
describe('GenerateReferencePostDto targetChannel', () => {
  function validate(body: Record<string, unknown>) {
    const dto = plainToInstance(GenerateReferencePostDto, {
      strategy: 'EXPERT_ANSWER',
      brandStrength: 1,
      ...body,
    });
    return validateSync(dto as object);
  }

  it('accepts a bare subreddit name', () => {
    for (const name of ['pottery', 'r_place', 'AskReddit', 'a_b_1', 'abc']) {
      expect(validate({ targetChannel: name })).toHaveLength(0);
    }
  });

  // The `r/` prefix is the mistake a human copying from the address bar
  // actually makes, and it must fail here rather than reach Reddit as a
  // subreddit literally named "r".
  it('rejects an r/-prefixed name', () => {
    const errors = validate({ targetChannel: 'r/pottery' });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('targetChannel');
  });

  // Reddit's own rule: 3-21 characters, letters/digits/underscore only.
  it('rejects names outside reddit’s own shape', () => {
    for (const name of ['ab', 'a'.repeat(22), 'has space', 'has-dash', '']) {
      const errors = validate({ targetChannel: name });
      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe('targetChannel');
    }
  });

  // Omitted is the norm: a reddit→reddit generation resolves the subreddit
  // from the opportunity, and every non-reddit target ignores the field.
  it('leaves the field optional', () => {
    expect(validate({})).toHaveLength(0);
    expect(validate({ targetChannel: undefined })).toHaveLength(0);
  });
});
