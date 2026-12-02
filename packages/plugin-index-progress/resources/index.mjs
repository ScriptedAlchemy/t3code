let input = "";
for await (const chunk of process.stdin) input += chunk;
const value = JSON.parse(input);
if (typeof value.text !== "string") throw new Error("Expected source text.");
const symbols = [
  ...value.text.matchAll(/\b(?:const|function|class|interface|type)\s+[A-Za-z_$][\w$]*/g),
].length;
process.stdout.write(JSON.stringify({ symbols }));
