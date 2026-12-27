sub initControls()
    initPlaybackTools()
    m.settings = m.top.findNode("settings")
    m.options = m.top.findNode("options")
    m.optionsDefaultFocus = m.options.focusBitmapUri
    m.playbar = m.top.findNode("playbar")
    m.toggle = m.top.findNode("toggle")
    m.toggleIcon = m.top.findNode("toggleIcon")
    m.playhead = m.top.findNode("playhead")
    m.videoIcons = {
        close:"back", videoQueue:"queue", settings:"settings", next:"next"
        languages:"subtitles", styles:"subtitles", timing:"quality", autoplay:"play", intro:"next"
        room:"people", markers:"bookmark", devices:"devices", keep:"plus", information:"info"
        tracks:"back", chapters:"bookmark", speed:"speed", timers:"timer", quality:"quality"
    }
    m.time = m.top.findNode("time")
    m.bar = m.top.findNode("bar")
    m.hide = m.top.findNode("hide")
    m.hide.observeField("fire", "hideControls")
    m.options.observeField("itemSelected", "applyChoice")
end sub

function clockText(seconds as float) as string
    hours = int(seconds / 3600)
    minutes = int(seconds / 60) mod 60
    suffix = ":" + right("0" + (int(seconds) mod 60).toStr(), 2)
    if hours = 0 then return minutes.toStr() + suffix
    return hours.toStr() + ":" + right("0" + minutes.toStr(), 2) + suffix
end function

sub positionChanged()
    if not m.player.visible or m.trailer then return
    checkResume()
    checkCommand()
    ready = m.player.state = "playing" or m.player.state = "paused"
    if m.pauseAt <> invalid and ready and abs(m.player.position - m.pauseAt) < 2
        m.pauseAt = invalid
        m.player.control = "pause"
    end if
    nowPlaying = snapshot()
    promptAt(nowPlaying.time, nowPlaying.duration)
    if not m.playbar.visible or not m.player.visible then return
    m.time.text = clockText(nowPlaying.time)
    m.bar.width = 0
    m.playhead.visible = nowPlaying.duration > 0
    if nowPlaying.duration > 0
        m.time.text += " / " + clockText(nowPlaying.duration)
        amount = int(1144 * nowPlaying.time / nowPlaying.duration)
        if amount < 0 then amount = 0
        if amount > 1144 then amount = 1144
        m.bar.width = amount
        m.playhead.translation = [59 + amount,97]
    end if
end sub

sub showControls()
    if m.settings.visible then return
    m.playbar.visible = true
    m.toggleIcon.visible = true
    m.hide.control = "stop"
    if m.player.state = "playing"
        m.toggleIcon.uri = "pkg:/images/pause.png"
        m.toggle.text = "OK to pause"
        m.hide.control = "start"
    else if m.player.state = "paused"
        m.toggleIcon.uri = "pkg:/images/play.png"
        m.toggle.text = "OK to play"
    else
        m.toggleIcon.visible = false
        m.toggle.text = "Loading…"
    end if
    positionChanged()
end sub

sub hideControls()
    if m.player.state = "playing" then m.playbar.visible = false
end sub

sub seekTo(seconds as float, remote = false as boolean)
    if seconds < 0 then seconds = 0
    if m.stream.duration > 0 and seconds > m.stream.duration then seconds = m.stream.duration
    if not remote then reportRoom({action:"seek",position:seconds})
    if seconds < m.stream.offset or (m.stream.growing = true and seconds > m.stream.offset + m.player.duration * m.mediaRate)
        ' A seek outside a remuxed playlist can still copy from a new keyframe.
        restartAt(seconds, {forceConversion: m.stream.mode = "hls" and not canRetryVideo()})
        return
    end if
    if not remote then previewAt(seconds)
    m.resumeAt = 0
    paused = m.holdPause or m.player.state = "paused"
    m.player.autoPlayAfterSeek = not paused
    m.pauseAt = invalid
    m.player.seek = (seconds - m.stream.offset) / m.mediaRate
    showControls()
    ' Only the next decoder event can confirm the new playhead.
    if paused then m.pauseAt = (seconds - m.stream.offset) / m.mediaRate
end sub

function videoKey(key as string) as boolean
    m.streak = 0
    if promptAction(key) then return true
    if m.settings.visible
        if m.remotePage <> invalid
            if key = "back" then remoteBack()
            return true
        end if
        if m.top.findNode("syncHint").visible and adjustTiming(key) then return true
        if key = "back" then videoBack()
        if key = "options" then closeOptions()
        return true
    end if
    if key = "back"
        finishVideo("return")
    else if key = "play" or key = "OK"
        m.pauseAt = invalid
        m.holdPause = not (m.holdPause or m.player.state = "paused")
        if m.holdPause
            m.player.control = "pause"
            reportRoom({action:"pause",position:snapshot().time})
        else
            m.player.control = "resume"
            reportRoom({action:"play",position:snapshot().time})
        end if
    else if key = "left" or key = "replay"
        seekTo(snapshot().time - 10)
    else if key = "right"
        seekTo(snapshot().time + 10)
    else if key = "fastforward"
        seekTo(snapshot().time + 30)
    else if key = "rewind"
        seekTo(snapshot().time - 30)
    else if key = "down" or key = "up" or key = "options"
        openOptions()
    else
        return false
    end if
    return true
end function

sub addOption(text as string, action as object, selected = false as boolean)
    node = m.menu.createChild("ContentNode")
    if selected then text += "    ·    Current"
    node.title = text
    if m.player.visible and (m.optionParent = "" or m.optionsHeading.text = "Playback settings")
        icon = m.videoIcons[action.kind]
        if action.kind = "seek"
            if action.time = 0 then icon = "restart" else icon = "next"
        else if action.kind = "change"
            icon = "play"
            if action.value.aid <> invalid then icon = "audio"
            if action.value.sid <> invalid then icon = "subtitles"
        end if
        if icon <> invalid then listIcon(node, icon)
    end if
    m.actions.push(action)
end sub

' Back and the first row on a submenu take the same path. Keep the opener
' focused so a second visit does not require scrolling through audio tracks.
sub videoBack()
    if m.optionParent = "settings"
        playbackSettings(m.settingsCursor)
    else if m.optionParent = "queue"
        showVideoQueue(m.queueCursor)
    else if m.optionParent = "markers"
        editMarkers(m.markerCursor)
    else if m.optionParent = "languages"
        cancelSubtitleRequest()
        chooseLanguage()
    else if m.optionParent = "options"
        openOptions()
    else
        closeOptions()
    end if
end sub

sub openOptions()
    m.top.findNode("syncHint").visible = false
    clearPreview()
    cancelSubtitleRequest()
    if not m.settings.visible
        m.paused = m.holdPause or m.player.state = "paused"
        m.videoCursor = 0
    end if
    m.optionParent = ""
    m.loadingQueue = false
    m.optionsHeading.text = "Playback options"
    if not m.paused and m.room = invalid then m.player.control = "pause"
    m.playbar.visible = false
    m.settings.visible = true
    m.prompt.visible = false
    m.menu = createObject("roSGNode", "ContentNode")
    m.actions = []
    addOption("Return to video", {kind: "close"})
    if m.library.menus = true and not m.roomGuest and m.active.alternate = invalid
        addOption("Queue    ·    "+m.videoCount.toStr(),{kind:"videoQueue"})
    end if
    if hasPlaybackSettings() then addOption("Settings", {kind:"settings"})
    if m.stream.next <> invalid and not m.roomGuest then addOption("Next    " + m.stream.next.label, {kind: "next", target: m.stream.next})
    for each segment in m.stream.segments
        if segment.start <= m.last and m.last < segment.end
            addOption("Skip " + segment.kind, {kind: "seek", time: segment.end})
        end if
    end for
    addOption("Play from beginning", {kind: "seek", time: 0})
    for each track in m.stream.audioTracks
        label = "Audio    " + track.label
        if track.detail <> invalid then label += "   " + track.detail
        addOption(label, {kind: "change", value: {aid: track.id}}, track.selected)
    end for
    if m.stream.subTracks.count() > 0
        addOption("Subtitles    Off", {kind: "change", value: {sid: 0}}, m.stream.sid = 0)
        for each track in m.stream.subTracks
            label = "Subtitles    " + track.label
            if track.detail <> invalid then label += "   " + track.detail
            addOption(label, {kind: "change", value: {sid: track.id}}, track.selected)
        end for
    end if
    if m.stream.subtitleLanguages <> invalid then addOption("Find subtitles", {kind:"languages"})
    if canRetryVideo() then addOption("Try compatible playback", {kind: "change", value: {forceConversion: true}})
    if m.stream.audioDelay <> invalid and m.stream.subDelay <> invalid then addOption("Audio and subtitle sync",{kind:"timing"})
    if not m.roomGuest
        if m.autoplay then label = "Autoplay    On" else label = "Autoplay    Off"
        addOption(label, {kind:"autoplay"})
    end if
    if m.stream.skipIntro = true then label = "Skip intros automatically    On" else label = "Skip intros automatically    Off"
    if not m.roomGuest then addOption(label, {kind:"intro"})
    if m.active.type = "episode" or m.active.type = "movie"
        label = "Watch Together"
        if m.room <> invalid then label += "    ·    " + m.room.code
        addOption(label, {kind:"room"})
        if isOwner() and m.stream.duration > 0 and m.active.alternate = invalid and m.active.extra <> true
            addOption("Skip markers",{kind:"markers"})
        end if
        if m.playersAvailable = true and m.room = invalid and m.active.alternate = invalid and m.active.extra <> true
            addOption("Move playback or control",{kind:"devices"})
        end if
    end if
    if m.library.menus = true
        if m.stream.subStyle <> invalid then addOption("Subtitle appearance",{kind:"styles"})
        if m.stream.keepEpisodes = true then addOption("Keep episodes",{kind:"keep"})
        addOption("Playback information",{kind:"information"})
    end if
    showPlaybackMenu(m.videoCursor)
end sub

sub closeOptions()
    cancelSubtitleRequest()
    m.loadingQueue = false
    m.top.findNode("syncHint").visible = false
    m.settings.visible = false
    m.top.setFocus(true)
    if not m.paused and m.room = invalid then m.player.control = "resume"
    showControls()
end sub

sub restartAt(seconds as float, change as object, profileQuality = false as boolean)
    m.destination = seconds
    m.restartPaused = m.holdPause or m.player.state = "paused" or m.pauseAt <> invalid
    if m.settings.visible then m.restartPaused = m.paused
    m.choice = {aid: m.stream.aid, sid: m.stream.sid, quality: m.stream.quality, subStyle: m.stream.subStyle, serverSpeed:m.mediaRate}
    m.choice.append(change)
    if profileQuality then m.choice.delete("quality")
    finishVideo("restart")
end sub

sub applyChoice()
    if m.options.itemSelected < 0 or m.options.itemSelected >= m.actions.count() then return
    action = m.actions[m.options.itemSelected]
    if m.song.visible
        selectAudioOption(action)
        return
    end if
    if m.optionParent = ""
        m.videoCursor = m.options.itemSelected
        m.optionParent = "options"
    end if
    if action.kind = "settings"
        playbackSettings()
    else if action.kind = "chapters"
        chapterOptions()
    else if left(action.kind,5) = "video"
        videoQueueOption(action)
    else if left(action.kind,7) = "quality"
        qualityChoice(action)
    else if left(action.kind,6) = "timing"
        timingChoice(action)
    else if left(action.kind,6) = "marker"
        markerChoice(action)
    else if action.kind = "devices"
        openRemotes(m.active)
    else if action.kind = "remote"
        remoteChoice(m.options.itemSelected)
    else if action.kind = "information"
        showPlaybackInfo()
    else if action.kind = "speed"
        beginPlaybackMenu("Playback speed", "settings")
        cursor = 1
        for each rate in [0.5,0.75,1.0,1.25,1.5,1.75,2.0]
            if rate = m.mediaRate then cursor = m.actions.count()
            addOption(rate.toStr()+"×",{kind:"rate",rate:rate},rate=m.mediaRate)
        end for
        showPlaybackMenu(cursor)
    else if action.kind = "rate"
        if action.rate = m.mediaRate
            closeOptions()
        else
            saveChoice({speed:action.rate})
            reportRoom({action:"rate",rate:action.rate})
            restartAt(snapshot().time,{serverSpeed:action.rate})
        end if
    else if action.kind = "styles"
        styles()
    else if action.kind = "style"
        rememberVideoChoice({subStyle:action.style})
        restartAt(snapshot().time,{subStyle:action.style})
    else if action.kind = "keep"
        keepVideo()
    else if left(action.kind,4) = "room"
        roomOption(action)
    else if action.kind = "languages"
        if m.subRequest = invalid then chooseLanguage()
    else if action.kind = "tracks"
        videoBack()
    else if action.kind = "searchSubs" or action.kind = "saveSub"
        searchTracks(action)
    else if action.kind = "next"
        ' A heartbeat may have replaced or cleared the next item while the
        ' list was focused. Never play a title other than the one displayed.
        if sameNext(action.target, m.stream.next)
            finishVideo("next")
        else
            openOptions()
        end if
    else if action.kind = "timers"
        sleepOptions()
    else if action.kind = "sleep"
        m.sleep = invalid
        if action.minutes <> 0 then m.sleep = {minutes:action.minutes, atEnd:action.minutes=-1, started:createObject("roTimespan")}
        closeOptions()
    else if action.kind = "autoplay"
        m.autoplay = not m.autoplay
        closeOptions()
    else if action.kind = "intro"
        m.stream.skipIntro = m.stream.skipIntro <> true
        saveChoice({skipIntro:m.stream.skipIntro})
        closeOptions()
    else if action.kind = "change"
        if m.library.menus = true then rememberVideoChoice(action.value)
        restartAt(snapshot().time, action.value)
    else
        closeOptions()
        if action.kind = "seek" then seekTo(action.time)
    end if
end sub
