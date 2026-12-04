import type {
  Message,
  MessageReaction,
  PartialMessageReaction,
  User,
  PartialUser,
} from "discord.js";
import { guildOwnershipService } from "../../guilds/discord/index.js";
import { xpService } from "./services.js";
export async function onXpMessage(message: Message) {
  const guild = message.guild;
  if (!guild || message.author.bot || message.webhookId || message.system) return;
  await xpService.awardEvent(guild.id, message.author.id, "messages", () =>
    guildOwnershipService.isVerified(guild),
  );
}
export async function onXpReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
) {
  const reactor = user.partial ? await user.fetch() : user;
  if (reactor.bot) return;
  const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
  const guild = message.guild;
  if (
    !guild ||
    message.author.bot ||
    message.webhookId ||
    message.system ||
    message.author.id === reactor.id
  )
    return;
  await xpService.awardEvent(guild.id, reactor.id, "reactions", () =>
    guildOwnershipService.isVerified(guild),
  );
}
