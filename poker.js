'use strict';

const { randomInt } = require('node:crypto');
const ranks = '23456789TJQKA';
const suits = 'cdhs';

function shuffle() {
  const deck = [...suits].flatMap(suit => [...ranks].map(rank => rank + suit));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function compare(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function five(cards) {
  const values = cards.map(card => ranks.indexOf(card[0]) + 2).sort((a, b) => b - a);
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  const groups = [...counts].sort(([a, ac], [b, bc]) => bc - ac || b - a);
  const [high, count] = groups[0];
  const rest = groups.slice(1).map(([value]) => value);
  const flush = cards.every(card => card[1] === cards[0][1]);
  const straight = groups.length === 5
    ? (values[0] - values[4] === 4 ? values[0] : values.join() === '14,5,4,3,2' ? 5 : 0)
    : 0;
  if (flush && straight) return [8, straight];
  if (count === 4) return [7, high, ...rest];
  if (count === 3 && groups[1][1] === 2) return [6, high, ...rest];
  if (flush) return [5, ...values];
  if (straight) return [4, straight];
  if (count === 3) return [3, high, ...rest];
  if (count === 2 && groups[1][1] === 2) return [2, high, ...rest];
  if (count === 2) return [1, high, ...rest];
  return [0, ...values];
}

function bestFive(cards) {
  let result = { score: [-1], cards: [] };
  for (let a = 0; a < cards.length; a++) {
    for (let b = a + 1; b < cards.length; b++) {
      const group = cards.filter((_, i) => i !== a && i !== b);
      const score = five(group);
      if (compare(score, result.score) > 0) result = { score, cards: group };
    }
  }
  return result;
}

function best(cards) {
  return bestFive(cards).score;
}

function requireRule(condition, message) {
  if (!condition) throw new Error(message);
}

class Hand {
  constructor(seats, dealer, small, big, deck = shuffle()) {
    this.players = seats.map(seat => ({ seat, cards: [], paid: 0, bet: 0, folded: false, last: null }));
    this.dealer = dealer;
    this.big = big;
    this.deck = deck;
    this.board = [];
    this.street = 'preflop';
    this.price = big;
    this.increment = big;
    this.turn = 0;
    this.actor = null;
    this.result = null;
    this.log = [];
    const button = this.players.findIndex(p => p.seat.index === dealer);
    const sb = this.players.length === 2 ? button : this.next(button);
    const bb = this.next(sb);
    this.dealOrder = [];
    for (let round = 0; round < 2; round++) {
      for (let step = 1; step <= this.players.length; step++) {
        const player = this.players[this.next(button, step)];
        this.dealOrder.push(player.seat.id);
        player.cards.push(this.deck.pop());
      }
    }
    this.pay(this.players[sb], Math.min(small, this.players[sb].seat.stack));
    this.pay(this.players[bb], Math.min(big, this.players[bb].seat.stack));
    this.log.push({ name: this.players[sb].seat.name, action: 'SB', amount: this.players[sb].bet },
      { name: this.players[bb].seat.name, action: 'BB', amount: this.players[bb].bet });
    this.advance(bb);
  }

  next(index, step = 1) {
    return (index + step) % this.players.length;
  }

  pay(player, amount) {
    player.seat.stack -= amount;
    player.bet += amount;
    player.paid += amount;
  }

  options() {
    if (this.actor === null) return null;
    const player = this.players[this.actor];
    const max = player.bet + player.seat.stack;
    const canRaise = this.players.some(p => p !== player && !p.folded && p.seat.stack > 0)
      && max > this.price && (player.last === null || this.price - player.last >= this.increment);
    return {
      call: Math.min(this.price - player.bet, player.seat.stack),
      raise: canRaise ? { min: Math.min(this.price + this.increment, max), max } : null
    };
  }

  act(id, action, amount) {
    const player = this.players[this.actor];
    requireRule(player?.seat.id === id, '还没轮到你行动');
    const options = this.options();
    const opening = this.price === 0;
    switch (action) {
      case 'fold': player.folded = true; break;
      case 'check': requireRule(options.call === 0, '有下注待跟'); break;
      case 'call': requireRule(options.call > 0, '当前可以过牌'); this.pay(player, options.call); break;
      case 'raise': {
        requireRule(options.raise && Number.isSafeInteger(amount) &&
          amount >= options.raise.min && amount <= options.raise.max, '加注金额超出范围');
        this.pay(player, amount - player.bet);
        this.increment = Math.max(this.increment, amount - this.price);
        this.price = amount;
        break;
      }
      default: throw new Error('未知操作');
    }
    this.log.push({ name: player.seat.name, action: action === 'raise' && opening ? 'bet' : action,
      amount: action === 'raise' ? amount : action === 'call' ? options.call : undefined });
    player.last = this.price;
    this.advance(this.actor);
  }

  forceFold(player) {
    if (player.folded || this.result) return false;
    if (this.players[this.actor] === player) this.act(player.seat.id, 'fold');
    else {
      player.folded = true;
      this.log.push({ name: player.seat.name, action: 'fold' });
      const previousActor = this.actor;
      this.advance(this.next(previousActor, this.players.length - 1));
      if (this.actor === previousActor) this.turn--;
    }
    return true;
  }

  advance(from) {
    const remaining = this.players.filter(player => !player.folded);
    if (remaining.length === 1) return this.settle(false);
    const funded = remaining.filter(player => player.seat.stack > 0);
    const needsTurn = player => {
      if (!funded.includes(player)) return false;
      if (funded.length === 1) return player.bet < Math.max(...remaining.filter(p => p !== player).map(p => p.bet));
      return player.last === null || player.bet < this.price;
    };
    for (let step = 1; step <= this.players.length; step++) {
      const index = this.next(from, step);
      if (needsTurn(this.players[index])) {
        if (funded.length === 1) this.price = Math.max(...remaining.filter(p => p !== funded[0]).map(p => p.bet));
        this.actor = index;
        this.turn++;
        return;
      }
    }
    if (this.street === 'river') return this.settle(true);
    this.deck.pop();
    const flop = this.board.length === 0;
    for (let i = 0; i < (flop ? 3 : 1); i++) this.board.push(this.deck.pop());
    this.street = ['flop', 'turn', 'river'][this.board.length - 3];
    this.log.push({ action: this.street, cards: this.board.slice(flop ? 0 : -1) });
    this.price = 0;
    this.increment = this.big;
    for (const player of this.players) {
      player.bet = 0;
      player.last = null;
    }
    this.advance(this.players.findIndex(p => p.seat.index === this.dealer));
  }

  settle(showdown) {
    this.actor = null;
    const order = [...this.players].sort((a, b) =>
      ((a.seat.index - this.dealer + 11) % 12) - ((b.seat.index - this.dealer + 11) % 12));
    const scores = new Map(this.players.filter(p => showdown && !p.folded)
      .map(p => [p, bestFive([...this.board, ...p.cards])]));
    const levels = [...new Set(this.players.map(p => p.paid).filter(Boolean))].sort((a, b) => a - b);
    const payouts = new Map();
    const pots = [];
    let previous = 0;
    for (const level of levels) {
      const contributors = order.filter(p => p.paid >= level);
      const amount = (level - previous) * contributors.length;
      previous = level;
      let winners = contributors.filter(p => !p.folded);
      const refund = contributors.length === 1 || winners.length === 0;
      if (refund) winners = contributors;
      else if (showdown) {
        const strongest = winners.map(p => scores.get(p).score).sort((a, b) => compare(b, a))[0];
        winners = winners.filter(p => compare(scores.get(p).score, strongest) === 0);
      }
      winners.forEach((player, i) => {
        const share = Math.floor(amount / winners.length) + Number(i < amount % winners.length);
        player.seat.stack += share;
        payouts.set(player.seat.id, (payouts.get(player.seat.id) || 0) + share);
      });
      pots.push({ amount, winners: winners.map(p => p.seat.id), refund });
    }
    const winners = new Set(pots.filter(pot => !pot.refund).flatMap(pot => pot.winners));
    for (const p of this.players) {
      if (winners.has(p.seat.id)) this.log.push({ name: p.seat.name, action: 'win', amount: payouts.get(p.seat.id) });
    }
    this.result = {
      showdown, pots,
      players: this.players.map(p => ({
        id: p.seat.id, name: p.seat.name, paid: p.paid, received: payouts.get(p.seat.id) || 0,
        cards: scores.has(p) ? p.cards : [], rank: scores.get(p)?.score[0] ?? null, bestCards: scores.get(p)?.cards || []
      }))
    };
  }
}

module.exports = { Hand, best, compare, requireRule };
