export async function start(version: string, print: (text: string) => void, run: () => Promise<number>): Promise<number> {
  if (Number.parseInt(version, 10) < 22) {
    print(`SessionWeave setup needs Node 22 or later; this is ${version}. Without it, the skill shows how to connect with curl.\n`);
    return 1;
  }
  return run();
}
