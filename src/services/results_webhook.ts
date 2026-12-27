import { config } from '../config/environment';

/** How long the webhook may take to answer. Nobody waits for it, but a request must not hang around for ever. */
export const RESULTS_WEBHOOK_TIMEOUT_MS = 5000;

/**
 * Posts a stored result to the results webhook, if one is configured. Never throws. Not to be awaited by anything
 * that somebody waits for: the webhook is somebody else's server.
 */
export async function postMatchResultToWebhook(matchResult: any): Promise<void> {
  if (!config.api.resultsWebhookUrl) {
    console.log('No RESULTS_WEBHOOK_URL configured, skipping match posting');
    return;
  }

  try {
    console.log('Raw webhook URL from config:', config.api.resultsWebhookUrl);

    // Validate and parse the URL
    let webhookUrl: string = '';
    try {
      // Remove quotes if they exist in the environment variable
      webhookUrl = config.api.resultsWebhookUrl.replace(/['"]/g, '');
      console.log('Cleaned webhook URL:', webhookUrl);

      // Validate URL format
      new URL(webhookUrl);
      console.log('URL validation passed');
    } catch (urlError) {
      console.error('Invalid webhook URL format:', webhookUrl || config.api.resultsWebhookUrl);
      console.error('URL parsing error:', urlError);
      return;
    }

    // Send the MatchResult data directly to the webhook
    const matchResultObj = matchResult.toObject();

    // Remove MongoDB-specific fields, and the fields the payload never had: an external consumer reads this, so
    // a queue match is sent exactly as it always was. Only a tournament match adds its context and result source.
    // The same goes for the map selection: without one (a random map) the payload does not mention it.
    const {
      _id,
      __v,
      resultSource,
      tournamentId,
      encounterId,
      gameNumber,
      edits,
      mapSelection,
      rated,
      acceptance,
      refusedReason,
      forcedBy,
      ...cleanedData
    } = matchResultObj;
    const isTournamentMatch = tournamentId != null || encounterId != null;
    const tournamentData = Object.fromEntries(
      Object.entries({
        resultSource,
        tournamentId,
        encounterId,
        gameNumber,
        // Only said when it is false: a rated tournament game looks as it did before the flag existed.
        ...(rated === false ? { rated } : {}),
      }).filter(([, value]) => value != null),
    );

    const webhookData = {
      ...cleanedData,
      ...(isTournamentMatch ? tournamentData : {}),
      ...(mapSelection ? { mapSelection } : {}),
      server: isTournamentMatch ? 'tournament' : 'queue',
    };

    console.log('Webhook payload:', JSON.stringify(webhookData, null, 2));

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(webhookData),
      signal: AbortSignal.timeout(RESULTS_WEBHOOK_TIMEOUT_MS),
    });

    if (response.ok) {
      console.log(`Successfully posted match ${matchResult.matchId} to webhook`);
    } else {
      console.error(`Failed to post match to webhook: ${response.status} ${response.statusText}`);
    }
  } catch (error) {
    console.error('Error posting match to webhook:', error);
  }
}
