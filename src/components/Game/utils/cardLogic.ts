import React from 'react';
import styles from '../../../../styles/Game.module.css';

// Card ordering/strength come from the shared pure engine so client
// highlighting can never drift from server trick resolution.
export { getCardValue, getCardSuit, getCardStrength } from '../../../../lib/game/engine';
import { getCardStrength } from '../../../../lib/game/engine';

// Get color class based on suit - moved from Game.tsx
export function getCardColorClass(card: string): string {
  if (!card || card.length < 2) return '';
  const naipe = card.charAt(card.length - 1);
  return naipe === '♥' || naipe === '♦' ? styles.redCard : styles.blackCard;
}

// Get suit symbol class - moved from Game.tsx
export function getSuitClass(card: string): string {
  if (!card || card.length < 2) return '';
  const naipe = card.charAt(card.length - 1);
  switch (naipe) {
    case '♣': return styles.clubSuit;
    case '♥': return styles.heartSuit;
    case '♠': return styles.spadeSuit;
    case '♦': return styles.diamondSuit;
    default: return '';
  }
}

// Format card for display - moved from Game.tsx
export function formatCard(card: string): { value: string; suit: string } {
  if (!card || card.length < 2) return { value: '', suit: '' };
  return { 
    value: card.substring(0, card.length - 1),
    suit: card.charAt(card.length - 1)
  };
}

// Card sorting utility for player hands
export function sortCardsByStrength(cards: string[], manilha?: string): string[] {
  return [...cards].sort((a, b) => {
    return getCardStrength(a, manilha) - getCardStrength(b, manilha);
  });
} 