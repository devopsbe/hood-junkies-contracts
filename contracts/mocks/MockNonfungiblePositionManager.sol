// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "../interfaces/INonfungiblePositionManager.sol";

interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @dev Minimal V3 pool stand-in: holds reserves, exposes slot0 and a flat oracle.
///      Spot (`sqrtPriceX96`) and the oracle tick are set separately so tests can pull them apart.
contract MockUniV3Pool {
    address public token0;
    address public token1;
    uint160 public sqrtPriceX96;
    int24 public tick;
    uint32 public createdAt;
    uint16 public cardinalityNext = 1;

    constructor(address _t0, address _t1, uint160 _sqrtPriceX96) {
        token0 = _t0;
        token1 = _t1;
        sqrtPriceX96 = _sqrtPriceX96;
        createdAt = uint32(block.timestamp);
    }

    function setSqrtPriceX96(uint160 p) external {
        sqrtPriceX96 = p;
    }

    function setTick(int24 t) external {
        tick = t;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, tick, 0, 1, cardinalityNext, 0, true);
    }

    function observations(uint256) external view returns (uint32, int56, uint160, bool) {
        return (createdAt, 0, 0, true);
    }

    /// @dev Cumulative = tick × time, so any window averages to `tick`.
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory cum, uint160[] memory liq) {
        cum = new int56[](secondsAgos.length);
        liq = new uint160[](secondsAgos.length);
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            cum[i] = int56(tick) * int56(uint56(block.timestamp - secondsAgos[i]));
        }
    }

    function increaseObservationCardinalityNext(uint16 next) external {
        if (next > cardinalityNext) cardinalityNext = next;
    }
}

/// @dev Mock NonfungiblePositionManager: deploys a MockUniV3Pool and parks deposited tokens in it.
///      Like the real one, it only takes both tokens at the pool's ratio and enforces the minimums.
contract MockNonfungiblePositionManager is INonfungiblePositionManager {
    uint256 private constant Q96 = 2 ** 96;

    address public lastPool;
    uint256 public nextTokenId = 1;
    mapping(uint256 => uint128) public positionLiquidity;
    mapping(uint256 => address) public positionToken0;
    mapping(uint256 => address) public positionToken1;
    uint256 public collectable0;
    uint256 public collectable1;

    /// @dev Fees returned by the next collect(); fund this contract with the tokens first.
    function setCollectable(uint256 a0, uint256 a1) external {
        collectable0 = a0;
        collectable1 = a1;
    }

    function createAndInitializePoolIfNecessary(address token0, address token1, uint24, uint160 sqrtPriceX96)
        external
        payable
        returns (address pool)
    {
        if (lastPool == address(0)) lastPool = address(new MockUniV3Pool(token0, token1, sqrtPriceX96));
        return lastPool;
    }

    function mint(MintParams calldata p)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        tokenId = nextTokenId++;
        (amount0, amount1) = _fit(p.amount0Desired, p.amount1Desired, p.amount0Min, p.amount1Min);
        liquidity = uint128(amount0 + amount1);
        positionLiquidity[tokenId] = liquidity;
        positionToken0[tokenId] = p.token0;
        positionToken1[tokenId] = p.token1;
        IERC20(p.token0).transferFrom(msg.sender, lastPool, amount0);
        IERC20(p.token1).transferFrom(msg.sender, lastPool, amount1);
    }

    function increaseLiquidity(IncreaseLiquidityParams calldata p)
        external
        payable
        returns (uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        require(positionToken0[p.tokenId] != address(0), "Unknown position");
        (amount0, amount1) = _fit(p.amount0Desired, p.amount1Desired, p.amount0Min, p.amount1Min);
        liquidity = uint128(amount0 + amount1);
        require(liquidity > 0, "Zero liquidity");
        positionLiquidity[p.tokenId] += liquidity;
        IERC20(positionToken0[p.tokenId]).transferFrom(msg.sender, lastPool, amount0);
        IERC20(positionToken1[p.tokenId]).transferFrom(msg.sender, lastPool, amount1);
    }

    function decreaseLiquidity(DecreaseLiquidityParams calldata p)
        external
        payable
        returns (uint256 amount0, uint256 amount1)
    {
        amount0 = uint256(p.liquidity) / 2;
        amount1 = uint256(p.liquidity) / 2;
        positionLiquidity[p.tokenId] -= p.liquidity;
    }

    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1) {
        (amount0, amount1) = (collectable0, collectable1);
        (collectable0, collectable1) = (0, 0);
        if (amount0 > 0) IERC20(positionToken0[p.tokenId]).transfer(p.recipient, amount0);
        if (amount1 > 0) IERC20(positionToken1[p.tokenId]).transfer(p.recipient, amount1);
    }

    /// @dev Full-range position: token1 = token0 × price. Take the smaller leg in full, trim the other.
    function _fit(uint256 a0, uint256 a1, uint256 min0, uint256 min1) internal view returns (uint256, uint256) {
        uint256 sqrtP = MockUniV3Pool(lastPool).sqrtPriceX96();
        uint256 priceX96 = Math.mulDiv(sqrtP, sqrtP, Q96);
        uint256 need1 = Math.mulDiv(a0, priceX96, Q96);
        if (a1 > need1) a1 = need1;
        else a0 = Math.mulDiv(a1, Q96, priceX96);
        require(a0 >= min0 && a1 >= min1, "Price slippage check");
        return (a0, a1);
    }
}
