import { BadBody, SocialAbstract } from '../social.abstract';
import { PostDetails, SocialProvider } from './social.integrations.interface';
import { DouyinDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/douyin.dto';

/** Browser-extension native video/photo publishing; no server OAuth write route. */
export class DouyinProvider extends SocialAbstract implements SocialProvider {
  identifier = 'douyin';
  name = 'Douyin';
  isBetweenSteps = false;
  scopes: string[] = [];
  dto = DouyinDto;
  editor = 'normal' as const;
  // Disables the server write route; the browser extension publishes via Creator Center.
  extensionPublish = true;

  maxLength() {
    return 1000;
  }

  async generateAuthUrl() {
    return { url: '', codeVerifier: '', state: '' };
  }

  async authenticate(): Promise<string> {
    return 'Connect this account through the browser extension';
  }

  async refreshToken(): Promise<never> {
    throw new Error('Douyin has no server-side credential');
  }

  async post(_id: string, _token: string, posts: PostDetails[]): Promise<never> {
    throw new BadBody(
      this.identifier,
      '{}',
      JSON.stringify(posts?.[0] ?? {}),
      'Douyin publishing is only available through the browser extension'
    );
  }
}
