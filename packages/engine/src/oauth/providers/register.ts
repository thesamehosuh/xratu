import { registerOAuthProvider } from '../providerAuthRegistry';
import { openAiChatGptHandler } from './openaiChatGpt';

registerOAuthProvider(openAiChatGptHandler);
