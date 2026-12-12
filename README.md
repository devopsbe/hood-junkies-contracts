# Hood Junkies contracts

Solidity for the Hood Junkies protocol on Robinhood Chain (chain id `4663`). MIT licensed. This repository tracks the live deployment: every implementation it lists is verified on [Blockscout](https://robinhoodchain.blockscout.com). Each mainnet upgrade is a tag: `mainnet-v1` is the launch (10 Nov 2026), `mainnet-v2` added NFT boosters and JROK moves between Junkies, and `mainnet-v3` is the current code (audit fixes, 10 Dec 2026).

The NFT collection is minted on OpenSea. This repo is the protocol: JROK, rarity, Junkie Wallets (ERC-6551), staking, emissions, the Furnace, and the JunkieVault. Rates, boosters, and sinks are in [TOKENOMICS.md](TOKENOMICS.md).

## Deployed contracts

Holders use these addresses. JROK, EmissionsManager, JunkieRegistry, Staking, and Furnace are upgradeable proxies; the code behind each one is the implementation in the next table.

| Contract | Address |
|----------|---------|
| [JROKToken](https://robinhoodchain.blockscout.com/address/0x9450c313CB8D774b87c4eED23d1d14356427FCd7#code) | `0x9450c313CB8D774b87c4eED23d1d14356427FCd7` |
| [EmissionsManager](https://robinhoodchain.blockscout.com/address/0x0Fd887ac715b35E54BA618FF86c08F3470c0E159#code) | `0x0Fd887ac715b35E54BA618FF86c08F3470c0E159` |
| [JunkieRegistry](https://robinhoodchain.blockscout.com/address/0xF0EcdE78a458526E641fF431f344fC00AcD35536#code) | `0xF0EcdE78a458526E641fF431f344fC00AcD35536` |
| [Staking](https://robinhoodchain.blockscout.com/address/0xAfA4b49ae0C8ea88a2Bd86dd3C7F7C44d5860990#code) | `0xAfA4b49ae0C8ea88a2Bd86dd3C7F7C44d5860990` |
| [Furnace](https://robinhoodchain.blockscout.com/address/0x8dB340841C69ea397656293971e03Fa0AF831c9F#code) | `0x8dB340841C69ea397656293971e03Fa0AF831c9F` |
| [JunkieVault](https://robinhoodchain.blockscout.com/address/0x251e0D616071F85a93e73da7C17138108c8015F0#code) | `0x251e0D616071F85a93e73da7C17138108c8015F0` |
| [ERC6551Registry](https://robinhoodchain.blockscout.com/address/0xE2E4D483753c86e4AF76029fFB710165e25d922f#code) | `0xE2E4D483753c86e4AF76029fFB710165e25d922f` |
| [JunkieWallet](https://robinhoodchain.blockscout.com/address/0x20c4AF2d1599E36ff8379E7d925548E480b16b9c#code) | `0x20c4AF2d1599E36ff8379E7d925548E480b16b9c` |
| [SaleSplitter](https://robinhoodchain.blockscout.com/address/0xBDb2Aa5f49244c94145e2Dc5396099E7dFdD41e6#code) | `0xBDb2Aa5f49244c94145e2Dc5396099E7dFdD41e6` |
| JROK/WETH pool | `0xB6A3c4a7639aAd8329BDa0b0AC73af83D1423436` |
| NFT (OpenSea) | `0x25A44b169cd2956c003B743C804a2811b393C4Bf` |

## Current implementations

The same list is in [`deployments/4663.json`](deployments/4663.json).

| Proxy | Implementation |
|-------|----------------|
| JROKToken | [`0xE76200F25D0aCa887953A8D75666E1C9fA086734`](https://robinhoodchain.blockscout.com/address/0xE76200F25D0aCa887953A8D75666E1C9fA086734#code) |
| EmissionsManager | [`0x14Bb4C27Fc156c20669BB8E3864FB180aD2cf8e2`](https://robinhoodchain.blockscout.com/address/0x14Bb4C27Fc156c20669BB8E3864FB180aD2cf8e2#code) |
| JunkieRegistry | [`0x07b5e9A9c673b53FF2E5EF9E605786C10897f483`](https://robinhoodchain.blockscout.com/address/0x07b5e9A9c673b53FF2E5EF9E605786C10897f483#code) |
| Staking | [`0x5ed55a04Acb3bE8EC793E8Cd77ab1a793E136675`](https://robinhoodchain.blockscout.com/address/0x5ed55a04Acb3bE8EC793E8Cd77ab1a793E136675#code) |
| Furnace | [`0x11ee4f051F76b48bA342f9F15464676e8093efD3`](https://robinhoodchain.blockscout.com/address/0x11ee4f051F76b48bA342f9F15464676e8093efD3#code) |

## Known risks

- **Admin key.** One address, `0xA0545E30eaD4362078466A1AFfA41049aE123109`, holds the upgrade and admin roles on all five proxies and owns the NFT. It can upgrade any contract or pause. Those roles are moving to a 2-of-3 Safe; this section will list the Safe once the handoff is done.
- **Pause.** A pause stops claims, stakes, clock-ins, level-ups, and JROK moves. It does not stop exits: `requestUnstake`, `unstake`, and `settleOverdriveUpgrade` all work while paused.
- **Level-up randomness.** A level-up roll is `blockhash` of a later block. On an Arbitrum Orbit chain the sequencer can influence that hash, so the roll is not secure against the sequencer. Anyone may settle a roll. One left unsettled for 256 parent-chain blocks (about 51 minutes) is a loss.
- **Emissions governor.** Rates scale with the Furnace's 30-minute TWAP on a thin JROK/WETH pool, clamped to 25%–100% of base. Pushing the price down can cut emissions to a quarter until the next stamp. The keeper skips a stoke when the TWAP is more than `FLOOR_PCT` (5%) under its 6-hour median.
- **Not deployed.** `CommunityPot` and `GovernanceModule` are in `contracts/` with tests, but are not live.

## Build and test

```bash
npm install
npm run compile
npm test
```

`npm test` runs the local Hardhat suite. The tests in `test/fork/` replay launch and upgrades against a fork of Robinhood Chain and stay skipped unless you set `FORK=1` and `ROBINHOOD_RPC_URL`.

The scripts under `scripts/` are the launch, keeper, and upgrade steps the fork tests call. They read `PRIVATE_KEY` from the environment. Do not point them at mainnet.

## License

[MIT](LICENSE)
