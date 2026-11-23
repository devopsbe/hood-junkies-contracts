// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ISaleSplitterClaim {
    function claim(address payee, address payable to) external;
}

/// @dev A payee that can be switched to reject ETH. Stands in for a smart-account payee or treasury.
contract MockPayee {
    bool public accept;

    function setAccept(bool a) external {
        accept = a;
    }

    function claimFrom(address splitter) external {
        ISaleSplitterClaim(splitter).claim(address(this), payable(address(this)));
    }

    receive() external payable {
        require(accept, "no ETH");
    }
}
