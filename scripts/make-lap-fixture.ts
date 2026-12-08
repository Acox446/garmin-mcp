import { readFileSync, writeFileSync } from "node:fs";
import { Decoder, Encoder, Profile, Stream, type Mesg } from "@garmin/fitsdk";

const [source, destination] = process.argv.slice(2);
if (source === undefined || destination === undefined) throw new Error("usage: make-lap-fixture <real.fit> <fixture.fit>");

const PRIVATE_FIELD = /(Lat|Long|position|serial)/i;

function withoutPrivateFields<T extends Mesg>(mesg: T): T {
  return Object.fromEntries(Object.entries(mesg).filter(([field]) => !PRIVATE_FIELD.test(field))) as T;
}

function mesgNum(name: string): number {
  const num = Profile.MesgNum[name];
  if (num === undefined) throw new Error(`Unknown FIT message ${name}`);
  return num;
}

const { messages, errors } = new Decoder(Stream.fromByteArray(readFileSync(source))).read();
if (errors.length > 0) throw new Error(`Source FIT failed to decode: ${errors.map(String).join("; ")}`);

const encoder = new Encoder();
for (const fileId of messages.fileIdMesgs ?? []) encoder.onMesg(mesgNum("FILE_ID"), withoutPrivateFields(fileId));
for (const lap of messages.lapMesgs ?? []) encoder.onMesg(mesgNum("LAP"), withoutPrivateFields(lap));
for (const session of messages.sessionMesgs ?? []) encoder.onMesg(mesgNum("SESSION"), withoutPrivateFields(session));
writeFileSync(destination, encoder.close());
