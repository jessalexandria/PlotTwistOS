let tokens = [
    {
        tokenName: "United States Dollar",
        symbol: "USD",
        amount: "1,500.00",
        tokenPic: "https://i.imgur.com/YVp4vaH.png"
    },
    {
        tokenName: "Totl Credits",
        symbol: "CRED",
        amount: "1,500.00",
        tokenPic: "https://i.imgur.com/AXUyR10.png"
    },
    {
        tokenName: "Binance Smart Chain",
        symbol: "BNB",
        amount: "304.233",
        tokenPic: "https://i.imgur.com/bySQG24.png"
    },
    {
        tokenName: "Coinbase BASE",
        symbol: "BASE",
        amount: "500.095",
        tokenPic: "https://i.imgur.com/zjZLoQO.png"
    },
    {
        tokenName: "The Monte Crypto Casino Coin",
        symbol: "MONTECHIP",
        amount: "3,972,556.922",
        tokenPic: "https://i.imgur.com/dJQqnas.png"
    },
]

let getTokens = (user) => {
    return tokens;
}

window.getTokens = getTokens;