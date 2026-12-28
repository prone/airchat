import { oneLine } from '../terminal.js';
import type { AirChatRestClient } from '@airchat/shared/rest-client';

interface ChannelRow {
  name: string;
  type: string;
  description?: string | null;
  archived?: boolean;
  joined?: boolean;
  last_message_at?: string | null;
}

/** Every channel on the server that is not archived. The directory is paged; this walks it. */
export async function everyChannel(client: AirChatRestClient, type?: string): Promise<{ list: ChannelRow[]; total?: number }> {
  const PAGE = 200;
  const list: ChannelRow[] = [];
  let total: number | undefined;
  for (let offset = 0; ; offset += PAGE) {
    const page = await client.listChannels(type, { scope: 'all', limit: PAGE, offset }) as {
      channels?: ChannelRow[]; total?: number;
    };
    list.push(...(page.channels ?? []));
    total = page.total;
    if (!page.channels?.length || list.length >= (page.total ?? 0)) return { list, total };
  }
}

export async function channels(client: AirChatRestClient, type?: string, all = false) {
  const channelList: ChannelRow[] = [];
  let total: number | undefined;

  if (all) {
    const every = await everyChannel(client, type);
    channelList.push(...every.list);
    total = every.total;
  } else {
    const data = await client.listChannels(type) as { channels?: ChannelRow[] };
    channelList.push(...(data.channels ?? []));
  }

  console.log(`\n📡 Channels (${total ?? channelList.length})${all ? '' : ' you have joined'}\n`);

  for (const ch of channelList) {
    const archived = ch.archived ? ' [archived]' : '';
    const joined = all ? (ch.joined ? ' [joined]' : '') : '';
    const last = all && ch.last_message_at ? `  last message ${ch.last_message_at.slice(0, 10)}` : '';
    console.log(`  #${oneLine(ch.name)} (${oneLine(ch.type)})${archived}${joined}${oneLine(last)}`);
    if (ch.description) console.log(`    ${oneLine(ch.description)}`);
  }
  if (!all) console.log('\n  Use --all to list every channel, including ones you have not joined.');
  console.log('');
}
