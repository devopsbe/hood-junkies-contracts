// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @dev Mock SwapRouter02. Pulls tokenIn, pays tokenOut from its own balance at rate[tokenIn][tokenOut] (1e18 = 1:1).
contract MockSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    mapping(address => mapping(address => uint256)) public rate;

    function setRate(address tokenIn, address tokenOut, uint256 rate1e18) external {
        rate[tokenIn][tokenOut] = rate1e18;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut) {
        IERC20(params.tokenIn).transferFrom(msg.sender, address(this), params.amountIn);
        uint256 r = rate[params.tokenIn][params.tokenOut];
        if (r == 0) r = 1e18;
        amountOut = (params.amountIn * r) / 1e18;
        require(amountOut >= params.amountOutMinimum, "Too little received");
        require(IERC20(params.tokenOut).transfer(params.recipient, amountOut), "transfer failed");
    }
}
