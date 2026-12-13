import path from 'node:path';
type Token = object;
type Entry = { executable?: boolean; name: string; type: 'file' | 'directory' | 'link' | 'other' };
interface NativeDirectory {
    pin(root: string): Token;
    child(parent: Token, name: string, create: boolean): Token;
    close(token: Token): void;
    write(parent: Token, name: string, bytes: Buffer, executable: boolean): void;
    read(parent: Token, name: string, limit: number): Buffer;
    list(parent: Token): Entry[];
    move(parent: Token, name: string, target: Token, destination: string): void;
}
// Node-API keeps this helper compatible with Node and Electron runtimes.
// Named directory operations stay in the local service, never in the renderer.
let loaded: NativeDirectory | undefined;
function native() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded ??= require(path.join(__dirname, 'safe_directory.node')) as NativeDirectory;
    return loaded;
}
export class SafeDirectory {
    private constructor(private readonly token: Token) {}
    static pin(root: string) { return new SafeDirectory(native().pin(root)); }
    child(name: string, create = false) { return new SafeDirectory(native().child(this.token, name, create)); }
    close() { native().close(this.token); }
    write(name: string, bytes: Buffer, executable = false) { native().write(this.token, name, bytes, executable); }
    read(name: string, limit: number) { return native().read(this.token, name, limit); }
    list() { return native().list(this.token); }
    move(name: string, target: SafeDirectory, destination: string) { native().move(this.token, name, target.token, destination); }
}
