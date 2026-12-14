let newActivity = [
    {
        user: "Joanna",
        outgoing: 1,
        status: "Pending Response",
        profilePic: "https://wallpapercave.com/wp/wp5861200.jpg",
        avatar: "https://i.imgur.com/4wHtPFC.png",
    },
    {
        user: "Athena",
        outgoing: 0,
        status: "Sent A Friend Request",
        profilePic: "https://i.quotev.com/oe6axmd7fklq.jpg",
        avatar: "https://i.imgur.com/4wHtPFC.png",
    },
    {
        user: "Derek",
        outgoing: 0,
        status: "Sent A Friend Request",
        profilePic: "https://wallpapers-clan.com/wp-content/uploads/2023/01/dark-aesthetic-boy-pfp-26.jpg",
        avatar: "https://i.imgur.com/xnLrWlF.png",
    },
]

let allActivity = [
    {
        user: "Athena",
        online: 1,
        status: "Watching Netflix",
        profilePic: "https://i.quotev.com/oe6axmd7fklq.jpg",
        avatar: "https://i.imgur.com/4wHtPFC.png",
    },
    {
        user: "Derek",
        online: 1,
        status: "Browsing Facebook",
        profilePic: "https://wallpapers-clan.com/wp-content/uploads/2023/01/dark-aesthetic-boy-pfp-26.jpg",
        avatar: "https://i.imgur.com/xnLrWlF.png",
    },
    {
        user: "Britney",
        online: 0,
        status: "Playing Xbox",
        profilePic: "https://i.pinimg.com/736x/6c/12/a8/6c12a8359754acb9f176c9155637c912.jpg",
        avatar: "https://i.imgur.com/4wHtPFC.png",
    },
    {
        user: "Chad",
        online: 0,
        status: "Watching Youtube",
        profilePic: "https://pics.craiyon.com/2023-07-05/08e88cbe3d3f4a89982229903c8b0329.webp",
        avatar: "https://i.imgur.com/xnLrWlF.png",
    },
    {
        user: "Eleanor",
        online: 0,
        status: "Shopping on Amazon",
        profilePic: "https://png.pngtree.com/background/20230613/original/pngtree-anime-girl-listening-to-music-picture-image_3381911.jpg",
        avatar: "https://i.imgur.com/4wHtPFC.png",
    },
]

let getNewActivity = (user) => {
    return newActivity;
}

let getAllActivity = (user) => {
    return allActivity;
}

window.getNewActivity = getNewActivity;
window.getAllActivity = getAllActivity;