import type { NextApiRequest, NextApiResponse } from 'next';
import { dbEnabled } from '../../lib/db';
import { getLeaderboard, getWinPercentageLeaderboard } from '../../lib/metricsCalculation';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ status: 'error', error: 'Method not allowed' });
  }

  try {
    if (!dbEnabled) {
      // DB-optional (Phase 3): clean unavailable state, not an error.
      return res.status(200).json({ status: 'unavailable', error: 'Leaderboard database not configured', leaderboard: null });
    }
    const { metric, limit } = req.query;

    // Validate metric parameter
    const validMetrics = [
      'winPercentage',
      'perfectPredictionRate',
      'avgBetAccuracyScore', 
      'avgSurvivalRate',
      'multiplierEfficiency',
      'lastPlayerWinRate',
      'highPressureAccuracy'
    ];

    if (!metric || !validMetrics.includes(metric as string)) {
      return res.status(400).json({
        status: 'error',
        error: `Invalid metric. Must be one of: ${validMetrics.join(', ')}`
      });
    }

    // Parse limit parameter
    const limitNum = limit ? parseInt(limit as string) : 10;
    if (isNaN(limitNum) || limitNum < 1 || limitNum > 100) {
      return res.status(400).json({
        status: 'error',
        error: 'Limit must be a number between 1 and 100'
      });
    }

    // Get leaderboard data
    let leaderboard;
    if (metric === 'winPercentage') {
      leaderboard = await getWinPercentageLeaderboard(limitNum);
    } else {
      leaderboard = await getLeaderboard(
        metric as 'perfectPredictionRate' | 'avgBetAccuracyScore' | 'avgSurvivalRate' | 'multiplierEfficiency' | 'lastPlayerWinRate' | 'highPressureAccuracy',
        limitNum
      );
    }

    // Format the response with metric descriptions
    const metricDescriptions = {
      winPercentage: 'Win Percentage (%)',
      perfectPredictionRate: 'Perfect Prediction Rate (%)',
      avgBetAccuracyScore: 'Bet Accuracy Score (lower is better)',
      avgSurvivalRate: 'Survival Rate (%)',
      multiplierEfficiency: 'Multiplier Efficiency (%)',
      lastPlayerWinRate: 'Last Player Performance (%)',
      highPressureAccuracy: 'High-Pressure Accuracy (%)'
    };

    return res.status(200).json({
      status: 'success',
      metric: metric,
      description: metricDescriptions[metric as keyof typeof metricDescriptions],
      leaderboard: leaderboard.map((entry, index) => ({
        rank: index + 1,
        username: entry.username,
        value: entry.metricValue,
        gamesPlayed: 'gamesPlayed' in entry ? entry.gamesPlayed : entry.totalGamesPlayed,
        lastUpdated: 'lastCalculatedAt' in entry ? entry.lastCalculatedAt : null
      }))
    });

  } catch (error) {
    // Log the cause (pg error code etc.) server-side only; the raw
    // Drizzle message embeds the SQL text, so never return it.
    const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
    console.error('Error in leaderboard API:', {
      name: error instanceof Error ? error.name : 'UnknownError',
      code: (error as { code?: unknown })?.code,
      causeCode: (cause as { code?: unknown })?.code,
      causeMessage: cause instanceof Error ? cause.message : undefined,
    });
    return res.status(500).json({
      status: 'error',
      error: 'Failed to get leaderboard data'
    });
  }
} 