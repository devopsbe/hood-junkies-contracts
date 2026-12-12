# Hood Junkies — Tokenomics & Emissions Model

**Status:** Phase 0 source of truth. Do not freeze `EmissionsManager` constants until this file is accepted.  
**Token:** JROK (Junkie Rock) — **889,000,000 hard cap** (10M LP premint + 879M staking budget)  
**Collection:** 2,222 NFTs (OpenSea Studio on Robinhood Chain)

When the OpenSea rarity mix is known, re-run `node scripts/emissions-model.js` and only then freeze Common base `B` if weighted rarity `W` moved.

**Lifecycle, closed loop, and counters:** JROK_LIFECYCLE.md (not published).

**Mainnet (`4663`).** NFT `0x25A44b169cd2956c003B743C804a2811b393C4Bf`. JROK `0x9450c313CB8D774b87c4eED23d1d14356427FCd7`. EmissionsManager `0x0Fd887ac715b35E54BA618FF86c08F3470c0E159`. JunkieRegistry `0xF0EcdE78a458526E641fF431f344fC00AcD35536`. Staking `0xAfA4b49ae0C8ea88a2Bd86dd3C7F7C44d5860990`. Furnace `0x8dB340841C69ea397656293971e03Fa0AF831c9F`. SaleSplitter `0xBDb2Aa5f49244c94145e2Dc5396099E7dFdD41e6`. JunkieVault `0x251e0D616071F85a93e73da7C17138108c8015F0`. Pool `0xB6A3c4a7639aAd8329BDa0b0AC73af83D1423436`. The rest of the set is in [README.md](README.md).

---

## 1. What we keep from CJSCV2 / what we drop

### Keep
| Mechanic | Notes |
|----------|--------|
| Hard cap (lowered to **889M**) | 879M staking budget, 10M LP premint to the Furnace; allocations frozen after premint |
| Rarity ratios 1× / 2× / 4× / 10× | Common / Uncommon / Rare / Mythic |
| JROK-in-wallet boost | Multiplicative basis points |
| Mint to Junkie Wallet (ERC-6551) | Not to user EOA |
| Soft mint near cap | `min(accrued, remaining)` |
| 2% JROK withdrawal fee | **100% to the Furnace** (burn + LP via `stoke()`); fails closed if Furnace unset |
| ERC-20 partner boost | +5% each, +15% cap → **Booster Registry** |

### Drop from emissions (not necessarily from product)
| Mechanic | Why |
|----------|-----|
| Faction +4%, loyalty +10%, war +15% | Faction stays as **identity + burn** only |
| V1 early-staker 2× | Extractive; fights the safety ceiling |
| V1 daily emission pool | Safety ceiling makes it unnecessary |
| “Size for 100% unboosted over 1.6 years” | Ignored max stack; caused the 37.5% cut |

### Add
- **Level up / Overdrive:** an added paid gamble, not the old automatic 2×→5× stack. The staker pays JROK to the Furnace, then a locked block hash may raise a level (max 4). Levels 1–3 are level-ups. Level 4 is Overdrive. A win adds a bonus of the rarity base after the 3× cap. Cost scales by rarity weight 1 / 2 / 4 / 10. Unstake resets the level and the aura. A failed roll leaves the level unchanged and the JROK in the Furnace.
- Time-hold curve (V1, without early-staker bonus); **persist** `totalStakeDuration` across restakes
- NFT collection boosters (same shape as ERC-20)
- Annual 50% halving from `stakingStartTime`
- 72h unstake / rush-unstake burn
- **JROK stash snapshot:** the balance tier reads a snapshot taken at stake / claim / withdraw — no flash-deposit boosts
- **Booster lock:** Pipes and partner boosters cannot leave the Junkie Wallet while the NFT is staked
- **Per-Junkie 30-day lock** on top of the global launch lock
- **Epoch-split halving:** a claim spanning a halving boundary is priced per second in the epoch it was earned

---

## 2. Locked inputs

| Symbol | Value |
|--------|-------|
| `N` | 2,222 NFTs |
| `MAX_SUPPLY` | **889,000,000 JROK** |
| LP premint | 10,000,000 (`adminMint` → Furnace, then `freezeAllocations()`) |
| Staking budget `S` | **879,000,000** |
| Halving | 50% every 365 days → lifetime integral = **2× year-1 rate** |
| Expected participation (reporting) | 50% |
| Max stack | time-hold × JROK balance × ERC-20 boosters, **capped at 3×**, then × OG Pipe, then × partner NFTs (up to 1.40×). Both pipes and a full NFT boost on that cap pay **18.375×**. Overdrive level 4 adds another 1.5× of base, so that Junkie tops out at **19.875×**. No NFT boost: both pipes top out at **14.625×**, and no pipe tops out at **4.5×**. |

---

## 3. Reward formula

```
stack   = timeHold × jrokBalance
        × (10000 + erc20BoosterBps) / 10000
capped  = min(stack, 3×)                         ← MAX_BOOST_BPS
piped   = capped × ogBoonBps / 10000             ← Diamond 2.5×, Gold 1.75×, both 4.375×
nft     = piped × (10000 + nftBoosterBps) / 10000 ← up to +40%, after the pipe
bonus   = overdriveBonusBps / 10000              ← 0 unless level > 0 and snapshot ≥ 25,000
daily   = baseDaily(rarity) × (nft + bonus)
rewards = daily × elapsed / 1 day
        × 1 / 2^epoch
        × governor                               ← pool price vs seed, 25%–100%, time-weighted
```

`epoch = floor((t - stakingStartTime) / 365 days)`, capped at epoch 20. The divisor is applied **per second** across each epoch the claim window touches (epoch-split), so a late claim over a halving boundary is not penalised.

`jrokBalance` is the **snapshot** stored by Staking (`jrokBalanceSnapshot[tokenId]`), refreshed at stake, every claim, and every Staking-routed JROK withdraw — not the live wallet balance.

**Maximum stack:** time, stash, and partner tokens multiply to `2.00 × 2.00 × 1.15 = 4.60×`, and `EmissionsManager` clips that product at **3× base** (`MAX_BOOST_BPS = 30000`). The pipe multiplies the clipped rate, then the partner NFT boost (up to 1.40×). Both pipes on a full 3× stack pay **13.125×**. Both pipes and a full NFT boost pay **18.375×**. Both pipes with no other boosts pay **4.375×** (a Common cooks 262.5, not 180). The old uncapped product `2.00 × 2.00 × 2.50 × 1.75 × 1.40 × 1.15 = 28.175×` is still not what the contract pays. Overdrive then adds 150% of the rarity base. The pipe and the NFT boost do not multiply that bonus, so a capped Junkie with both pipes and a full NFT boost tops out at **19.875×** base. No NFT boost, both pipes: **14.625×**. No pipe: **4.5×**.

### Level up, then Overdrive (paid gamble, bonus on the rarity base)

This is an added paid gamble, not the old automatic 2×→5× stack. The holder pays first. The roll is the hash of the block two after the request, so the payer cannot shop for a win. Level 0 leaves the rate unchanged. `clockBonus` stays **50% of the rarity base** only. The level bonus does not touch it. Rarity rates stay **60 / 120 / 240 / 600**.

**Who can attempt.** Caller is the staker. The Junkie is staked, no unstake is pending, and the Junkie Wallet snapshot is at least **25,000 JROK** after the claim that opens the attempt. The cost leaves that Junkie Wallet for the Furnace. There is no 2% fee on that pull. JROK sitting only on the holder's own wallet does not pay it. The cook bonus stays on only if the snapshot is still at least 25,000 after the payment. A Common level 1 costs 48,000, so that wallet needs 73,000 to pay and keep the bonus.

A holder can move JROK between their own trapped Junkies with `transferJrokToJunkie`. No 2% fee. Both must be trapped, with no unstake pending. The move claims both first, so the open window pays at the old stash. It does not shorten the 30-day lock: while the source is locked, the target must unlock no sooner, or the move reverts `JrokStillLocked`. A pull to the holder's own wallet is still locked, then 2% to the Furnace. Gas is paid by the holder's EOA.

**Two calls.** `requestOverdriveUpgrade(tokenId)` pulls the attempt cost from the staker EOA to the Furnace immediately and stores `block.number + 2` as the hash block. `settleOverdriveUpgrade(tokenId)` may be called by anyone once that block is in the past. The roll is `keccak256(abi.encode(blockhash(hashBlock), tokenId)) mod 10000`. A claim settles a ripe attempt on its own. If 256 blocks pass and the hash is gone, the attempt is a loss and the pending request clears.

**Fail:** level unchanged, JROK stays in the Furnace. **Win:** level increments by one. Levels 1–3 are level-ups. Level 4 is Overdrive. Unstake sets the level and the equipped aura back to zero and deletes a pending roll. Max level **4**.

A win at level 2 equips CCFF00 Power, level 3 equips RASTA, and level 4 equips $JROK Storm. `setLevelAura` switches among auras that level has unlocked. Level 1 has no aura.

Common prices are below. Uncommon, Rare, and Mythic pay ×2, ×4, and ×10.

| Level | Common cost | Success | Bonus of base | Plain 2× stash, no other boosts | Already on the 3× cap |
|-------|-------------|---------|---------------|----------------------------------|------------------------|
| 1 | 48,000 | 90% | +50% | 2.5× | 3.5× |
| 2 | 96,000 | 70% | +75% | 2.75× | 3.75× |
| 3 | 144,000 | 50% | +100% | 3× | 4× |
| 4 Overdrive | 192,000 | 30% | +150% | 3.5× | 4.5× |

If level is above 0 and the snapshot is still at least 25,000 JROK, the daily rate gains `overdriveBonusBps / 10,000` of the rarity base after the pipe. The table above is the no-pipe path. On a top-stash Junkie with no other boosts that is **2.5×, 2.75×, 3×, 3.5×** instead of the plain 2× stash tier. A Junkie already sitting on the 3× cap with no pipe tops out at **4.5×** base at Overdrive. Both pipes on that same cap pay **13.125×** before the level bonus, and Overdrive level 4 then makes **14.625×**.

**Governor.** Every Furnace `stoke()` / `defend()` stamps pool price as bps of the seed price into `EmissionsManager`. Emissions pay that fraction of the boosted rate, clamped to **25%–100%**. It is time-weighted: each second of a claim window pays the governor level that was in force then, so waiting out a dip and claiming after a recovery does not restore the full rate. The clock-in bonus is not governed.

Base daily rates stay **60 / 120 / 240 / 600** (sized under the prior 5.29× model). With the cap lowered to 889M the pathological 5.29× path (~969M) **clips** at the wall via `mintTo`; limited OG Pipe supply is the practical brake on the higher theoretical max.

### Time-hold (persisted across restakes)

| Continuous stake duration | Multiplier |
|---------------------------|------------|
| 0–89 days | 1.00× |
| 90–179 days | 1.25× |
| 180–364 days | 1.50× |
| 365+ days | 2.00× |

### JROK balance in Junkie Wallet

Rescaled vs CJSC so day-to-tier ≈ same feel at Common T0 (~8 / 40 / 80 / 400 days):

| Balance | Multiplier |
|---------|------------|
| &lt; 500 | 1.00× |
| ≥ 500 | 1.10× |
| ≥ 2,500 | 1.25× |
| ≥ 5,000 | 1.50× |
| ≥ 25,000 | 2.00× |

All 2,222 wallets at tier 4 lock **55.55M JROK** (impossible on day 1; safety ceiling still assumes it).

### OG Boon (Junkie Pipes ERC-1155 in Junkie Wallet)

Separate category. Diamond (token id 1) and Gold (token id 2) **stack**. Extra copies of the **same** id do not.

| Pipe in Junkie Wallet | Multiplier |
|-----------------------|------------|
| None | 1.00× |
| Gold only (≥1 id 2) | 1.75× |
| Diamond only (≥1 id 1) | 2.50× |
| Both types | **4.375×**, applied after the 3× clip. A stack already at 3× pays **13.125×**. |

### NFT boosters
Up to **8** partner ERC-721s. Junkie Wallet holds ≥1 → **+5%** each, **+40% cap**.

### ERC-20 boosters
Up to **3** partner ERC-20s, admin threshold per slot → **+5%** each, **+15% cap**.

---

## 4. Provisional rarity mix (recompute `W` after OpenSea traits)

| Rarity | Share | Count | Weight |
|--------|-------|-------|--------|
| Common | 60% | 1,332 | 1× |
| Uncommon | 25% | 556 | 2× |
| Rare | 12% | 267 | 4× |
| Mythic | 3% | 67 | 10× |

`W = 4,182 / 2,222 ≈ 1.882`  
Common-equivalent NFTs = `N × W = 4,182`

---

## 5. Base rate derivation

Safety-lifetime identity:

```
N × W × B × M_max × 365 × 2  =  S
B  =  S / (N × W × 5.29 × 365 × 2)
B  ≈  61.30
```

**Rounded Common base `B` = 60 JROK/day**

| Rarity | Daily rate |
|--------|------------|
| Common | **60** |
| Uncommon | **120** |
| Rare | **240** |
| Mythic | **600** |

With `B = 60`, lifetime worst-case at 5.29× ≈ **969M** — above the 879M staking budget, so it **clips** at the cap. That is the point of lowering the wall: the expected path (~160M lifetime) sits far below it, and a mania year hits the hard ceiling instead of inflating supply. Do not raise `B` without re-running the model.

**Do not** size like CJSC (100% unboosted / 1.6 years → ~405 Common/day). At 5.29× that blows past the cap in months.

---

## 6. Scenario tables

These tables are the no-level path. A Junkie already on the 3× cap who then reaches Overdrive cooks at **4.5×** base with no pipe, and at **14.625×** with both pipes. That ceiling is not folded into the rows below.

Unboosted 100% network = `4,182 × 60 = 250,920` JROK/day.

Realistic year-1 average multiplier ≈ **1.75×** (time-hold blend ~1.315 × JROK ~1.20 × NFT ~1.05 × ERC-20 ~1.05).

### Year-1 minted JROK (before burns)

| Stake % | Unboosted | Realistic (1.75×) | Max (5.29×) |
|---------|-----------|-------------------|-------------|
| 25% | ~22.9M | ~40.1M | ~121.1M |
| 50% | ~45.8M | ~80.1M | ~242.2M |
| 75% | ~68.7M | ~120.2M | ~363.4M |
| 100% | ~91.6M | ~160.3M | ~484.5M |

### Lifetime

| Path | Approx minted |
|------|----------------|
| 50% × 1.75× + halvings | ~160M |
| 100% × 5.29× + halvings | ~969M → **clips at 879M** |

---

## 7. Does it hit the 889M cap in one year?

**Expected path: no. Pathological path: it hits the wall and stops.**

| Path | Year 1 | Lifetime |
|------|--------|----------|
| Expected (50%, 1.75×) | ~9% of supply | ~18% ever |
| Pathological (100%, 5.29×, no burns) | ~55% | clips at cap |

The hard cap is the backstop. `mintTo` mints `min(amount, remaining)`; `freezeAllocations()` means `adminMint` can never add to it.

---

## 8. Sinks

### Rush unstake
CJSC’s 50,000 ATH = 40 days of Common T0 (50k / 1,250).  
Same weight: `40 × 60 = 2,400` → **2,500 JROK** base.

The burn is `2,500 × rarity weight × live stash tier`. The Junkie wallet pays and sets the tier, both read before the rush claim, so this claim neither raises the fee nor covers it. If the stash is short, the rush reverts (`StashTooLow`). The holder wallet never pays and never approves. A Common needs at least 2,500 JROK in the stash to rush. A Mythic at 25,000 or more burns 50,000. Waiting 72h is still the cheap path.

### Faction draft (identity sink, not emissions)
**`2,000 × 2^switchCount` JROK**, 100% to the **Furnace**. Faction is identity only — no emission bonus, no wars this pass (see FACTION_WARS.md, not published).

### Level-up and Overdrive attempts
Common pays **48,000 / 96,000 / 144,000 / 192,000 JROK** for levels 1–4. Level 4 is Overdrive. Uncommon, Rare, and Mythic pay ×2, ×4, and ×10. **100% to the Furnace**, paid on the attempt. A failed roll does not refund. Unstake resets the level. See §3.

### Withdrawal fee
2% JROK fee on every JROK leaving a Junkie Wallet → **100% Furnace**. No ETH fee. If the Furnace is unset the withdraw reverts (`FurnaceNotSet`) — the fee cannot be bypassed.

### Clock-in streak (work for it)
`Staking.clockIn(tokenIds)` once a day per staked Junkie. Min 20h between punches; a gap over 48h resets the streak. From the **7th day in a row**, every punch banks one **bonus shift = 50% of the base rarity rate** (+30 / +60 / +120 / +300), paid on the next claim through `mintTo` (cap still applies). The bonus is on **base only** — no time-hold, stash, Pipes, partner multipliers, or overdrive — and it counts one clocked day at a time, so it can never be applied back over an unclaimed window.

Missed a day (48h–96h gap)? `saveStreak(tokenIds)` keeps the streak for **2 × that Junkie's boosted daily rate** in JROK, pulled from the staker's wallet → **100% Furnace**. `saveStreakFromWallet(tokenIds)` pays the same fee from the Junkie Wallet, with no approval and no 2% exit fee, after claiming the open cook. The missed day earns nothing. Bare Common: 120 JROK. Fully geared Mythic: ~16,900.

### The Furnace (one sink, one keeper call)

Every post-mint inflow lands in `Furnace.sol`:

| Inflow | Form |
|--------|------|
| OpenSea Studio primary **30%** | ETH |
| NFT royalties (sales + WETH offers) | ETH / WETH |
| 2% exit fee | JROK |
| Faction drafts | JROK |
| Overdrive attempts | JROK |
| Streak saves (2 × boosted daily) | JROK |
| Protocol LP swap fees | JROK + WETH (collected inside `stoke`) |

`stoke()` wraps ETH, collects LP fees, then splits inventory:

| Pool state | Deepen (LP) | Burn | Treasury |
|------------|-------------|------|----------|
| **Pilot light** — first 30 days after `seed()` (`pilotLightUntil`) | 80% | 20% | 0% |
| **Mature** | 50% of JROK and of WETH | 50% of JROK, 25% of WETH | **25% of WETH, unwrapped to ETH** |

JROK inventory is never sold for the treasury. The deepen slice is **zapped** into the protocol-owned JROK/WETH position. The burn slice buys JROK with its WETH and sends it to `0xdead`. Mature WETH sends 25% to the treasury at `0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402`. There is no SPY stream and no `serve()`.

The pilot light is time-based. It matches the 30-day JROK lock: nobody can sell during it, so there is nothing to defend. `setPilotLightUntil`, `setSeedPriceX96`, and `setDex` revert after `seed()`.

**Recovery reserve.** `earmark(toReserve, toPayout)` parks the reserve and sends the payout leg to the treasury as ETH in the same transaction. `defend()` spends up to **0.1 WETH a day** from the reserve on buy-and-burn, only while `priceBps() < 5000` (under 50% of seed). Launch plan: send 5 ETH to the Furnace after `seed()`, then `earmark(3 ether, 2 ether)`. The 2 ETH arrives in the treasury immediately.

### Studio primary

OpenSea keeps 10% before the creator share. Studio drop earnings pay one address: `SaleSplitter`. Of what the splitter receives: Glyph **17.5%** (`0xc7b88e0d49970607275aa138ce85f5d60b6fa52a`) / Uncle B **17.5%** (`0xa7ce207e577b7b1ca3ab18f82beeaa63e0335d6f`) / Ogbe **5%** (`0x5355107f02c6c1ffeab373699ba12b8463062e1c`) / treasury **30%** (`0x3FAc87ba5B77e26b9B638d91cd96c0D1BbBb6402`) / Furnace **30%** (remainder, including dust). Royalty receiver is the Furnace alone.

### Governance
`GovernanceModule` is not in this deploy. `UPGRADER_ROLE` stays on the deployer until a Safe exists. After `freezeAllocations()`, `addMinter` reverts.

---

## 9. Approaching the cap

1. Halving halves the faucet each year.
2. `EmissionsManager.mintTo` mints `min(amount, MAX_SUPPLY - totalSupply)`.
3. Claims may partially mint; accrual does not queue past the cap.
4. No daily network emission pool.

---

## 10. Circulating supply (realistic)

Year 1, 50% staked, 1.75×:

- Premint 10M + minted ~80M
- Slice stays in Junkie Wallets for boost tiers
- Burns: rush (100% dead), Furnace burn slice (exit fees, drafts, royalties, LP fees), buybacks from royalty ETH

**Circulating ≈ 85–88M after a year (~10% of cap)** if rewards mostly stay in wallets.  
Long run: expected lifetime mint ~160M + 10M premint − burns → **well under 200M circulating**. The ~700M of headroom absorbs a mania year; anything beyond it clips at 889M.

---

## 11. Contract constants checklist (for EmissionsManager)

| Constant | Value |
|----------|-------|
| `COMMON_DAILY_RATE` | 60 ether |
| `UNCOMMON_DAILY_RATE` | 120 ether |
| `RARE_DAILY_RATE` | 240 ether |
| `MYTHIC_DAILY_RATE` | 600 ether |
| Time-hold breakpoints | 90d / 180d / 365d → 1.0 / 1.25 / 1.5 / 2.0 |
| JROK tiers | 500 / 2,500 / 5,000 / 25,000 → 1.0 / 1.1 / 1.25 / 1.5 / 2.0 |
| Booster per slot | 500 bps, max 1500 bps (NFT and ERC-20 each) |
| Halving period | 365 days, factor 1/2, max epoch 20 |
| `UNSTAKING_DELAY` | 72 hours |
| `RUSH_UNSTAKE_COST` | 2,500 ether base → `0xdead`. Charge is base × rarity weight × live stash tier |
| `FACTION_DRAFT_BASE_COST` | 2,000 ether × 2^switchCount → Furnace |
| `CLOCK_BONUS_BPS` | 5,000 (50% of base per banked shift, from day 7 of a streak) |
| `CLOCK_MIN_GAP` / `CLOCK_MAX_GAP` / `CLOCK_SAVE_GAP` | 20h / 48h / 96h |
| `STREAK_SAVE_DAYS` | 2 × `boostedDailyRate` → Furnace |
| `JROKToken.MAX_SUPPLY` | 889,000,000 ether |
| `Furnace.PILOT_LIGHT_PERIOD` | 30 days from `seed()` (80/20), then 50 / 25 / 25 |
| `EmissionsManager.MAX_BOOST_BPS` | 30,000 (3× base on time, stash, and partner tokens). The OG Pipe multiplies after that clip, then partner NFTs. |
| `OVERDRIVE_MAX_LEVEL` | 4 (resets to 0 on unstake; level 4 is Overdrive) |
| `OVERDRIVE_MIN_SNAPSHOT` | 25,000 ether |
| `OVERDRIVE_BASE_COST` | 48,000 ether × next level × rarity weight → Furnace (Common 48k / 96k / 144k / 192k; weight 1 / 2 / 4 / 10) |
| `OVERDRIVE_SUCCESS_1` … `_4` | 9,000 / 7,000 / 5,000 / 3,000 (90% / 70% / 50% / 30%) |
| `OVERDRIVE_BONUS_1` … `_4` | 5,000 / 7,500 / 10,000 / 15,000 bps of the rarity base, added after the pipe. The pipe does not multiply this bonus. |
| `EmissionsManager.GOVERNOR_FLOOR_BPS` | 2,500 (emissions never below 25%) |
| `Furnace.DEFEND_TRIGGER_BPS` / `DEFEND_DAILY_MAX` | 5,000 (50% of seed) / 0.1 WETH per 24h |

---

## 12. Regenerate tables

```bash
node scripts/emissions-model.js
```

Edit the `INPUTS` block at the top of that script when the OpenSea rarity mix lands.
