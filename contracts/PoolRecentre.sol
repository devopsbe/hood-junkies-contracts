// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IUniswapV3PoolSwap {
    function slot0() external view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/**
 * @title PoolRecentre
 * @notice Moves an EMPTY Uniswap V3 pool to a chosen price. Anyone can open the JROK/WETH pool at a
 *         junk price before the Furnace seeds it, and `Furnace.seed` refuses a pool at the wrong price.
 *         With no liquidity in the way a swap moves the price for free. The router cannot do this
 *         because its callback rejects a swap that moves no tokens.
 * @dev Holds no funds and never pays: the callback reverts if the pool asks for a single token.
 */
contract PoolRecentre {
    error PoolHasLiquidity();
    error NotAtTarget();

    function recentre(address pool, uint160 sqrtPriceX96) external {
        (uint160 current, , , , , , ) = IUniswapV3PoolSwap(pool).slot0();
        if (current != sqrtPriceX96) {
            IUniswapV3PoolSwap(pool).swap(address(this), sqrtPriceX96 < current, 1, sqrtPriceX96, "");
            (current, , , , , , ) = IUniswapV3PoolSwap(pool).slot0();
        }
        if (current != sqrtPriceX96) revert NotAtTarget();
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external pure {
        if (amount0Delta > 0 || amount1Delta > 0) revert PoolHasLiquidity();
    }
}
