import { BadBody, SocialAbstract } from '../social.abstract';
import { PostDetails, SocialProvider } from './social.integrations.interface';
import { XiaohongshuDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/xiaohongshu.dto';

/** Browser-extension native video/photo publishing; no server OAuth write route. */
export class XiaohongshuProvider extends SocialAbstract implements SocialProvider {
  identifier = 'xiaohongshu';
  name = 'Xiaohongshu';
  isBetweenSteps = false;
  scopes: string[] = [];
  dto = XiaohongshuDto;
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
    throw new Error('Xiaohongshu has no server-side credential');
  }

  async post(_id: string, _token: string, posts: PostDetails[]): Promise<never> {
    throw new BadBody(
      this.identifier,
      '{}',
      JSON.stringify(posts?.[0] ?? {}),
      'Xiaohongshu publishing is only available through the browser extension'
    );
  }
}
