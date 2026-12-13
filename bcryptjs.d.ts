declare module "bcryptjs" {
  export function hashSync(value: string, rounds: number): string;
  export function compareSync(value: string, hash: string): boolean;
  export function hash(value: string, rounds: number): Promise<string>;
  export function compare(value: string, hash: string): Promise<boolean>;
  const bcrypt: {
    hashSync: typeof hashSync;
    compareSync: typeof compareSync;
    hash: typeof hash;
    compare: typeof compare;
  };
  export default bcrypt;
}
