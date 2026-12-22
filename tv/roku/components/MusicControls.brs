sub initSongTools()
    m.repeatMode = 0
    m.audioSleep = invalid
    m.audioView = ""
    m.lyrics = m.top.findNode("lyrics")
    m.lines = []
    m.lyricIndex = -1
    m.lyricSync = false
    m.lyricRequest = invalid
end sub

sub playSelection(item as object)
    tracks = []
    for each id in item.data.tracks
        song = m.trackMap[id.toStr()]
        if song <> invalid then tracks.push(song)
    end for
    if tracks.count() = 0
        m.status.text = "Refresh your music library to play this selection."
        return
    end if
    m.from = "music"
    m.queueTitle = currentMenu().data.title
    if item.data.title <> invalid then m.queueTitle = item.data.title
    m.queue = tracks
    if item.data.shuffle then shuffleUpcoming(0)
    clearMenus()
    m.grid.visible = false
    m.details.visible = false
    musicList("songs",0)
    playSong(0)
end sub

sub shuffleUpcoming(first as integer)
    for i = m.queue.count()-1 to first+1 step -1
        j = first + rnd(i-first+1)-1
        tmp = m.queue[i]
        m.queue[i] = m.queue[j]
        m.queue[j] = tmp
    end for
end sub

function nextSong(automatic as boolean) as integer
    if automatic and m.repeatMode = 2 then return m.songIndex
    if m.repeatMode = 1 and m.songIndex+1 >= m.queue.count() then return 0
    return m.songIndex+1
end function

sub openSongTools(view = "audio" as string, cursor = 0 as integer)
    m.audioView = view
    m.menu = createObject("roSGNode","ContentNode")
    m.actions = []
    m.settings.visible = true
    m.top.findNode("songLabels").visible = false
    if view = "audio"
        m.optionsHeading.text = "Now playing"
        addOption("Return to song",{kind:"close"})
        addOption("Queue     ·     " + m.queue.count().toStr(), {kind:"queue"})
        addOption("Show lyrics",{kind:"lyrics"})
        addOption("Shuffle upcoming songs",{kind:"shuffle"})
        modes = ["Off","All","One"]
        addOption("Repeat     ·     " + modes[m.repeatMode],{kind:"repeat"})
        if m.music.playlists.count() > 0 then addOption("Add to playlist",{kind:"add"})
        addOption("Sleep timer",{kind:"sleepMusic"})
    else if view = "queue"
        m.optionsHeading.text = "Queue"
        m.queueOffset = int(cursor/80)*80
        if m.queueOffset > 0 then addOption("Previous page",{kind:"page",index:m.queueOffset-1})
        for i = m.queueOffset to m.queueOffset+79
            if i >= m.queue.count() then exit for
            s = m.queue[i]
            addOption(s.title+"    ·    "+s.artist,{kind:"queueSong",index:i},i=m.songIndex)
        end for
        cursor -= m.queueOffset
        if m.queueOffset > 0 then cursor += 1
        if m.queueOffset+80 < m.queue.count() then addOption("Next page",{kind:"page",index:m.queueOffset+80})
    else if view = "editQueue"
        m.optionsHeading.text = m.queue[m.editIndex].title
        addOption("Play now",{kind:"jump"})
        if m.editIndex > m.songIndex+1 then addOption("Play next",{kind:"move"})
        if m.editIndex <> m.songIndex then addOption("Remove from queue",{kind:"remove"})
    else if view = "add"
        m.optionsHeading.text = "Add to playlist"
        for each list in m.music.playlists
            addOption(list.name,{kind:"addTo",id:list.id})
        end for
    else if view = "sleepMusic"
        m.optionsHeading.text = "Sleep timer"
        addOption("Off",{kind:"timer",minutes:0},m.audioSleep=invalid)
        for each period in [15,30,45,60,90]
            addOption(period.toStr()+" minutes",{kind:"timer",minutes:period})
        end for
        addOption("End of this song",{kind:"timer",minutes:-1})
    end if
    m.options.content = m.menu
    m.options.jumpToItem = cursor
    m.options.setFocus(true)
end sub

sub closeSongTools()
    m.audioView = ""
    m.settings.visible = false
    m.top.findNode("songLabels").visible = true
    m.lyrics.visible = false
    m.top.setFocus(true)
end sub

sub selectAudioOption(action as object)
    if action.kind = "queue"
        openSongTools("queue",m.songIndex)
    else if action.kind = "page"
        openSongTools("queue",action.index)
    else if action.kind = "queueSong"
        m.editIndex = action.index
        openSongTools("editQueue")
    else if action.kind = "add" or action.kind = "sleepMusic"
        openSongTools(action.kind)
    else if action.kind = "move" or action.kind = "remove"
        song = m.queue[m.editIndex]
        m.queue.delete(m.editIndex)
        if m.editIndex < m.songIndex then m.songIndex -= 1
        if action.kind = "move"
            m.queue.push(song)
            for i = m.queue.count()-1 to m.songIndex+2 step -1
                m.queue[i] = m.queue[i-1]
            end for
            m.queue[m.songIndex+1] = song
        end if
        updateTrackCount()
        openSongTools("queue",m.songIndex)
    else if action.kind = "repeat"
        m.repeatMode = (m.repeatMode+1) mod 3
        openSongTools("audio",4)
    else
        closeSongTools()
        if action.kind = "jump"
            finishSong(m.editIndex)
        else if action.kind = "lyrics"
            requestLyrics()
        else if action.kind = "shuffle"
            shuffleUpcoming(m.songIndex+1)
            openSongTools("queue",m.songIndex)
        else if action.kind = "timer"
            m.audioSleep = invalid
            if action.minutes <> 0 then m.audioSleep = {minutes:action.minutes,started:createObject("roTimespan")}
            audioState()
        else if action.kind = "addTo"
            if m.task <> invalid
                m.songState.text = "Saving playback. Please try again."
                return
            end if
            m.playlistTarget = action.id
            request("music/playlists/add",{profile:m.profile.id,key:m.key,id:action.id,trackIds:[m.track.id]})
        end if
    end if
end sub

sub updateTrackCount()
    m.top.findNode("trackCount").text = (m.songIndex + 1).toStr() + " / " + m.queue.count().toStr() + "    ·    " + m.queueTitle
end sub
